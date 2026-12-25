use super::*;
use crate::runner::RunFuture;

#[test]
fn histo2mri_prefers_stage_names_and_falls_back_to_legacy_files() {
    use crate::tools::histo2mri::RENAMED;
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path();
    let legacy = [
        ("section_cleanslide_qc.png", "qc_00_cleanslide_stages.png"),
        ("section_roi_pairs.png", "qc_02_patch_matches.png"),
        ("section_roi_3d.png", "qc_03_roi_plane_3d.png"),
        ("section_roi_support.png", "qc_04_roi_support.png"),
        (
            "section_histo_in_mri_space_all.png",
            "qc_06_refined_sheet.png",
        ),
        (
            "section_histo_in_mri_volume.png",
            "qc_07_sheet_in_mri_volume.png",
        ),
        ("section_mri_on_histo_all.png", "qc_08_mri_on_histology.png"),
        (
            "section_mri_on_histo_rgb.png",
            "qc_09_mri_on_histology_rgb.png",
        ),
    ];
    for (source, _) in legacy {
        std::fs::write(out.join(source), source).unwrap();
    }
    rename_outputs(out, RENAMED).unwrap();
    for (source, target) in legacy {
        assert_eq!(std::fs::read_to_string(out.join(target)).unwrap(), source);
    }
    assert!(!out.join("qc_01_preprocessed_inputs.png").exists());

    let both = tempfile::tempdir().unwrap();
    let out = both.path();
    std::fs::write(out.join("section_qc_02_patch_matches.png"), b"new").unwrap();
    std::fs::write(out.join("section_roi_pairs.png"), b"old").unwrap();
    rename_outputs(out, RENAMED).unwrap();
    rename_outputs(out, RENAMED).unwrap();
    assert_eq!(
        std::fs::read(out.join("qc_02_patch_matches.png")).unwrap(),
        b"new"
    );
}

struct SlowStop(Arc<tokio::sync::Notify>);

impl Runner for SlowStop {
    fn kind(&self) -> RunnerKind {
        RunnerKind::Simulate
    }

    fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
        crate::tools::ToolPaths::container()
    }

    fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
        let stopped = self.0.clone();
        Box::pin(async move {
            context
                .status
                .report(RunnerEvent::Running { state: None })?;
            context.cancel.cancelled().await;
            stopped.notified().await;
            Ok(RunOutcome::Cancelled)
        })
    }
}

fn options(dir: &Path) -> StoreOptions {
    StoreOptions {
        simulated: true,
        cpu: false,
        gpu: Arc::default(),
        retain: Duration::from_secs(3600),
        parallel: 1,
        data_dir: dir.to_path_buf(),
        max_download_bytes: 1024,
        profiles: Profiles::local(),
    }
}

#[tokio::test]
async fn cancellation_does_not_finish_or_delete_before_runner_exit() {
    let dir = tempfile::tempdir().unwrap();
    let job_dir = dir.path().join("jobs/id");
    std::fs::create_dir_all(job_dir.join("out")).unwrap();
    let stopped = Arc::new(tokio::sync::Notify::new());
    let store = JobStore::new(
        Arc::new(SlowStop(stopped.clone())),
        crate::tools::registry(),
        options(dir.path()),
    );
    store.start(Duration::from_secs(60));
    store
        .submit(
            SubmissionIdentity {
                owner: "owner".into(),
                key: "key".into(),
                fingerprint: "test".into(),
            },
            "id".into(),
            crate::tools::registry()[0].clone(),
            ValidatedJob {
                tool: "nesvor".into(),
                command: "reconstruct".into(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: vec![] },
                options: serde_json::Map::new(),
                warnings: vec![],
            },
            job_dir.clone(),
        )
        .unwrap();
    while store.view("id").unwrap().status != Status::Running {
        tokio::task::yield_now().await;
    }
    store.cancel("id").unwrap();
    assert_eq!(store.view("id").unwrap().status, Status::Cancelling);
    assert!(store.view("id").unwrap().finished_at.is_none());
    assert_eq!(
        store.delete("id").await,
        Err(DeleteError::Conflict(
            "cancel and wait for termination before deletion"
        ))
    );
    let (events, _) = store.subscribe("id").unwrap();
    assert!(!events.iter().any(|event| matches!(event, Event::Done(_))));
    stopped.notify_one();
    while store.view("id").unwrap().status != Status::Cancelled {
        tokio::task::yield_now().await;
    }
    store.shutdown().await;
    assert!(job_dir.join("job.json").exists());
}

/// A job that is cancelled while Docker refuses it the GPU does not start again.
#[tokio::test]
async fn a_cancelled_job_does_not_start_again_on_the_cpu() {
    struct Refuses(Arc<Mutex<Vec<bool>>>, Arc<tokio::sync::Notify>);
    impl Runner for Refuses {
        fn kind(&self) -> RunnerKind {
            RunnerKind::Simulate
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, request: RunRequest, context: RunContext) -> RunFuture {
            self.0.lock().unwrap().push(request.gpu);
            let refuse = self.1.clone();
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                refuse.notified().await;
                Ok(match request.gpu {
                    true => RunOutcome::GpuRefused("no toolkit".into()),
                    false => RunOutcome::Exited(1),
                })
            })
        }
    }
    let tools = crate::tools::registry();
    let histo2mri = crate::tools::find(&tools, "histo2mri").unwrap();
    for (cancel, status, starts) in [
        (true, Status::Cancelled, vec![true]),
        (false, Status::Failed, vec![true, false]),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let job_dir = dir.path().join("jobs/id");
        std::fs::create_dir_all(job_dir.join("out")).unwrap();
        let (started, refuse) = (Arc::default(), Arc::new(tokio::sync::Notify::new()));
        let mut options = options(dir.path());
        options.gpu = Arc::new(crate::gpu::Gpu::fixed(GpuState::Works));
        let store = JobStore::new(
            Arc::new(Refuses(Arc::clone(&started), refuse.clone())),
            tools.clone(),
            options,
        );
        store.start(Duration::from_secs(60));
        let mut header = vec![0u8; 352];
        header[0..4].copy_from_slice(&348i32.to_le_bytes());
        header[344..348].copy_from_slice(b"n+1\0");
        let mri = crate::tools::ReceivedPart {
            name: "mri".into(),
            path: "/unused".into(),
            file_name: "mri.nii.gz".into(),
            gzipped: true,
            header,
            bytes: 1000,
        };
        let spec = serde_json::json!({
            "tool": "histo2mri", "command": "preprocess-mri", "options": {}
        });
        let job = histo2mri.validate(&spec, &[mri]).unwrap();
        store
            .submit(
                SubmissionIdentity {
                    owner: "owner".into(),
                    key: "key".into(),
                    fingerprint: "test".into(),
                },
                "id".into(),
                histo2mri.clone(),
                job,
                job_dir,
            )
            .unwrap();
        while store.view("id").unwrap().status != Status::Running {
            tokio::task::yield_now().await;
        }
        if cancel {
            store.cancel("id").unwrap();
        }
        while store.view("id").unwrap().finished_at.is_none() {
            refuse.notify_one();
            tokio::task::yield_now().await;
        }
        assert_eq!(store.view("id").unwrap().status, status);
        assert_eq!(*started.lock().unwrap(), starts);
        store.shutdown().await;
    }
}

/// The store does not report a job running before its runner does.
#[tokio::test]
async fn a_job_is_queued_until_the_runner_reports_running() {
    struct Held(Arc<tokio::sync::Notify>);
    impl Runner for Held {
        fn kind(&self) -> RunnerKind {
            RunnerKind::Simulate
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
            let release = self.0.clone();
            Box::pin(async move {
                release.notified().await;
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                release.notified().await;
                Ok(RunOutcome::Failed {
                    code: "scheduler-failed",
                    message: "TIMEOUT".into(),
                })
            })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let job_dir = dir.path().join("jobs/id");
    std::fs::create_dir_all(job_dir.join("out")).unwrap();
    let release = Arc::new(tokio::sync::Notify::new());
    let store = JobStore::new(
        Arc::new(Held(release.clone())),
        crate::tools::registry(),
        options(dir.path()),
    );
    store.start(Duration::from_secs(60));
    store
        .submit(
            SubmissionIdentity {
                owner: "owner".into(),
                key: "key".into(),
                fingerprint: "test".into(),
            },
            "id".into(),
            crate::tools::registry()[0].clone(),
            ValidatedJob {
                tool: "nesvor".into(),
                command: "reconstruct".into(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: vec![] },
                options: serde_json::Map::new(),
                warnings: vec![],
            },
            job_dir,
        )
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let view = store.view("id").unwrap();
    assert_eq!(view.status, Status::Queued);
    assert_eq!(view.position, 0);
    assert!(view.started_at.is_none());
    release.notify_one();
    while store.view("id").unwrap().status != Status::Running {
        tokio::task::yield_now().await;
    }
    release.notify_one();
    while store.view("id").unwrap().status != Status::Failed {
        tokio::task::yield_now().await;
    }
    let view = store.view("id").unwrap();
    assert_eq!(view.error.unwrap().code, "scheduler-failed");
    assert!(view.scheduler.is_none());
    store.shutdown().await;
}

/// A job that could not be stopped blocks new work, also after a restart: it is
/// cancelled only once nothing of it runs.
#[tokio::test]
async fn a_restart_does_not_take_a_job_for_cancelled_that_may_still_run() {
    for kind in [RunnerKind::Docker, RunnerKind::Native] {
        cancel_without_an_answer_and_restart(kind).await;
    }
}

async fn cancel_without_an_answer_and_restart(kind: RunnerKind) {
    struct Stuck {
        kind: RunnerKind,
        answers: bool,
    }
    impl Runner for Stuck {
        fn kind(&self) -> RunnerKind {
            self.kind
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                context.cancel.cancelled().await;
                Err(std::io::Error::other("no answer"))
            })
        }
        fn recover(&self, id: &str, submitted: bool) -> std::io::Result<crate::runner::Recovery> {
            assert_eq!((id, submitted), ("id", false));
            match self.answers {
                true => Ok(crate::runner::Recovery::Interrupted),
                false => Err(std::io::Error::other("no answer")),
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let job_dir = dir.path().join("jobs/id");
    std::fs::create_dir_all(job_dir.join("out")).unwrap();
    let start = |answers| {
        JobStore::new(
            Arc::new(Stuck { kind, answers }),
            crate::tools::registry(),
            options(dir.path()),
        )
    };
    let store = start(false);
    store.start(Duration::from_secs(60));
    store
        .submit(
            SubmissionIdentity {
                owner: "owner".into(),
                key: "key".into(),
                fingerprint: "test".into(),
            },
            "id".into(),
            crate::tools::registry()[0].clone(),
            ValidatedJob {
                tool: "nesvor".into(),
                command: "reconstruct".into(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: vec![] },
                options: serde_json::Map::new(),
                warnings: vec![],
            },
            job_dir,
        )
        .unwrap();
    while store.view("id").unwrap().status != Status::Running {
        tokio::task::yield_now().await;
    }
    store.cancel("id").unwrap();
    while store.view("id").unwrap().error.is_none() {
        tokio::task::yield_now().await;
    }
    let view = store.view("id").unwrap();
    assert_eq!(view.status, Status::Cancelling);
    assert_eq!(view.error.unwrap().code, "termination-unconfirmed");
    assert!(store.runner_health().is_err());

    assert!(start(false).recover().is_err());
    let restarted = start(true);
    restarted.recover().unwrap();
    let view = restarted.view("id").unwrap();
    assert_eq!(view.status, Status::Cancelled);
    assert!(view.error.is_none());
    assert!(restarted.runner_health().is_ok());
}

#[tokio::test]
async fn slow_subscriber_does_not_stall_job_and_keeps_complete_log_and_last_error() {
    struct ChattyRunner;
    impl Runner for ChattyRunner {
        fn kind(&self) -> RunnerKind {
            RunnerKind::Simulate
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                // Emit more lines than both the bounded line queue (512) and the SSE broadcast buffer (4096).
                for i in 0..5_500 {
                    let _ = context.lines.send(format!("chatty-line-{i}")).await;
                }
                let _ = context
                    .lines
                    .send("2026-12-25 12:00:00 [ERROR] CUDA out of memory".into())
                    .await;
                Ok(RunOutcome::Exited(1))
            })
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let job_dir = dir.path().join("jobs/id");
    std::fs::create_dir_all(job_dir.join("out")).unwrap();
    let store = JobStore::new(
        Arc::new(ChattyRunner),
        crate::tools::registry(),
        options(dir.path()),
    );
    store.start(Duration::from_secs(60));
    store
        .submit(
            SubmissionIdentity {
                owner: "owner".into(),
                key: "key".into(),
                fingerprint: "test".into(),
            },
            "id".into(),
            crate::tools::registry()[0].clone(),
            ValidatedJob {
                tool: "nesvor".into(),
                command: "reconstruct".into(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: vec![] },
                options: serde_json::Map::new(),
                warnings: vec![],
            },
            job_dir.clone(),
        )
        .unwrap();
    // Subscribe like a browser SSE tab that stops reading completely.
    let (_replay, _stalled_browser) = store.subscribe("id").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while store.view("id").unwrap().finished_at.is_none() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "stalled SSE subscriber blocked the job"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let view = store.view("id").unwrap();
    assert_eq!(view.status, Status::Failed);
    assert!(
        view.error
            .as_ref()
            .unwrap()
            .message
            .contains("CUDA out of memory"),
        "last error lost: {:?}",
        view.error
    );
    let log = std::fs::read_to_string(job_dir.join("out/log.txt")).unwrap();
    assert!(log.contains("chatty-line-0\n"));
    assert!(log.contains("chatty-line-5499\n"));
    assert!(log.contains("CUDA out of memory\n"));
    assert!(
        log.lines().count() >= 5_501,
        "log.txt lost lines: {}",
        log.lines().count()
    );
    store.shutdown().await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn full_disk_log_write_failure_does_not_block_or_lose_last_error() {
    let dir = tempfile::tempdir().unwrap();
    let job_dir = dir.path().join("jobs/id");
    std::fs::create_dir_all(job_dir.join("out")).unwrap();
    let stopped = Arc::new(tokio::sync::Notify::new());
    let store = JobStore::new(
        Arc::new(SlowStop(stopped.clone())),
        crate::tools::registry(),
        options(dir.path()),
    );
    store
        .submit(
            SubmissionIdentity {
                owner: "owner".into(),
                key: "key".into(),
                fingerprint: "test".into(),
            },
            "id".into(),
            crate::tools::registry()[0].clone(),
            ValidatedJob {
                tool: "nesvor".into(),
                command: "reconstruct".into(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: vec![] },
                options: serde_json::Map::new(),
                warnings: vec![],
            },
            job_dir,
        )
        .unwrap();
    let (tx, rx) = mpsc::channel::<String>(crate::runner::LINE_QUEUE_CAPACITY);
    // /dev/full returns ENOSPC on every write: consume_lines must drop the file
    // handle after the first error and keep draining so the runner never blocks.
    let consumer = tokio::spawn(consume_lines(
        Arc::clone(&store),
        "id".into(),
        Some(PathBuf::from("/dev/full")),
        rx,
    ));
    for i in 0..1_200 {
        tx.send(format!("line-{i}")).await.unwrap();
    }
    tx.send("2026-12-25 12:00:00 [ERROR] out of disk space".into())
        .await
        .unwrap();
    drop(tx);
    tokio::time::timeout(Duration::from_secs(5), consumer)
        .await
        .expect("consume_lines blocked on ENOSPC")
        .unwrap();
    let inner = store.lock();
    let job = inner.jobs.get("id").unwrap();
    assert_eq!(last_error(job).as_deref(), Some("out of disk space"));
}
