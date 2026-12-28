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

fn nesvor_job() -> ValidatedJob {
    ValidatedJob {
        tool: "nesvor".into(),
        command: "reconstruct".into(),
        inputs: crate::tools::JobInputs::Nesvor { stacks: vec![] },
        options: serde_json::Map::new(),
        warnings: vec![],
    }
}

fn identity(key: &str) -> SubmissionIdentity {
    SubmissionIdentity {
        owner: "owner".into(),
        key: key.into(),
        fingerprint: format!("fp-{key}"),
    }
}

#[tokio::test]
async fn unconfirmed_non_cancel_termination_fails_closed_blocks_queue_protects_files_and_recovers_as_interrupted(
) {
    struct DisconnectRunner {
        starts: Arc<Mutex<Vec<String>>>,
        release: Arc<tokio::sync::Notify>,
        recover_ok: bool,
    }
    impl Runner for DisconnectRunner {
        fn kind(&self) -> RunnerKind {
            RunnerKind::Docker
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, request: RunRequest, context: RunContext) -> RunFuture {
            self.starts.lock().unwrap().push(request.job_id);
            let release = self.release.clone();
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                release.notified().await;
                Ok(RunOutcome::TerminationUnconfirmed(
                    "Docker did not confirm that the container neurodesk-compute-job1 is gone"
                        .into(),
                ))
            })
        }
        fn recover(&self, id: &str, submitted: bool) -> std::io::Result<crate::runner::Recovery> {
            assert_eq!((id, submitted), ("job1", false));
            if self.recover_ok {
                Ok(crate::runner::Recovery::Interrupted)
            } else {
                Err(std::io::Error::other(
                    "Docker did not confirm that the container is gone",
                ))
            }
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let job1_dir = dir.path().join("jobs/job1");
    let job2_dir = dir.path().join("jobs/job2");
    let job3_dir = dir.path().join("jobs/job3");
    for job_dir in [&job1_dir, &job2_dir, &job3_dir] {
        std::fs::create_dir_all(job_dir.join("out")).unwrap();
    }
    let starts = Arc::new(Mutex::new(Vec::new()));
    let release = Arc::new(tokio::sync::Notify::new());
    let mut opts = options(dir.path());
    opts.retain = Duration::ZERO;
    let store = JobStore::new(
        Arc::new(DisconnectRunner {
            starts: Arc::clone(&starts),
            release: Arc::clone(&release),
            recover_ok: false,
        }),
        crate::tools::registry(),
        opts.clone(),
    );
    store.start(Duration::from_secs(60));
    let tool = crate::tools::registry()[0].clone();
    store
        .submit(
            identity("k1"),
            "job1".into(),
            tool.clone(),
            nesvor_job(),
            job1_dir.clone(),
        )
        .unwrap();
    while store.view("job1").unwrap().status != Status::Running {
        tokio::task::yield_now().await;
    }
    // Queue a second job while job1 is running.
    store
        .submit(
            identity("k2"),
            "job2".into(),
            tool.clone(),
            nesvor_job(),
            job2_dir,
        )
        .unwrap();
    assert_eq!(store.view("job2").unwrap().status, Status::Queued);

    // Job1 loses connection and cannot confirm container removal without user cancel.
    release.notify_one();
    while store.view("job1").unwrap().error.is_none() {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;

    let view1 = store.view("job1").unwrap();
    assert_eq!(view1.status, Status::Running);
    assert!(view1.finished_at.is_none());
    assert_eq!(view1.error.unwrap().code, "termination-unconfirmed");

    // Queued work must NOT start, and new admissions must fail closed.
    assert_eq!(*starts.lock().unwrap(), vec!["job1"]);
    assert_eq!(store.view("job2").unwrap().status, Status::Queued);
    assert!(store.runner_health().is_err());
    assert!(matches!(
        store.submit(identity("k3"), "job3".into(), tool, nesvor_job(), job3_dir),
        Err(SubmitError::Unavailable(_))
    ));

    // Files are protected from deletion and retention sweeping.
    assert!(matches!(
        store.delete("job1").await,
        Err(DeleteError::Conflict(_))
    ));
    let (replay, _) = store.subscribe("job1").unwrap();
    assert!(!replay.iter().any(|event| matches!(event, Event::Done(_))));
    store.sweep().await;
    assert!(job1_dir.join("job.json").exists());

    // Shutdown finishes promptly and preserves interruption (not user cancellation).
    tokio::time::timeout(Duration::from_secs(2), store.shutdown())
        .await
        .expect("shutdown should not hang when no task is executing");
    let record: model::Record =
        serde_json::from_slice(&std::fs::read(job1_dir.join("job.json")).unwrap()).unwrap();
    assert_eq!(record.state(), State::Running);
    assert!(!record.cancel_requested);

    // Restart refuses while exact container cannot be confirmed gone.
    let blocked = JobStore::new(
        Arc::new(DisconnectRunner {
            starts: Arc::clone(&starts),
            release: Arc::clone(&release),
            recover_ok: false,
        }),
        crate::tools::registry(),
        opts.clone(),
    );
    assert!(blocked.recover().is_err());

    // Restart succeeds once container is confirmed gone, resolving job1 as interrupted (not cancelled).
    let recovered = JobStore::new(
        Arc::new(DisconnectRunner {
            starts,
            release,
            recover_ok: true,
        }),
        crate::tools::registry(),
        opts,
    );
    recovered.recover().unwrap();
    let view1 = recovered.view("job1").unwrap();
    assert_eq!(view1.status, Status::Failed);
    assert_eq!(view1.error.unwrap().code, "interrupted");
    assert!(recovered.runner_health().is_ok());
}

#[tokio::test]
async fn ordinary_runner_error_and_docker_only_137_hint_keep_server_healthy() {
    struct FixedRunner {
        kind: RunnerKind,
        outcome: Mutex<Vec<std::io::Result<RunOutcome>>>,
    }
    impl Runner for FixedRunner {
        fn kind(&self) -> RunnerKind {
            self.kind
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
            let next = self.outcome.lock().unwrap().remove(0);
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                next
            })
        }
    }

    // Docker: ordinary spawn error + status 137 hint both stay terminal without failing closed.
    let dir = tempfile::tempdir().unwrap();
    for id in ["spawn-err", "killed-137"] {
        std::fs::create_dir_all(dir.path().join("jobs").join(id).join("out")).unwrap();
    }
    let store = JobStore::new(
        Arc::new(FixedRunner {
            kind: RunnerKind::Docker,
            outcome: Mutex::new(vec![
                Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "could not start docker",
                )),
                Ok(RunOutcome::Exited(137)),
            ]),
        }),
        crate::tools::registry(),
        options(dir.path()),
    );
    store.start(Duration::from_secs(60));
    let tool = crate::tools::registry()[0].clone();
    store
        .submit(
            identity("k1"),
            "spawn-err".into(),
            tool.clone(),
            nesvor_job(),
            dir.path().join("jobs/spawn-err"),
        )
        .unwrap();
    while store.view("spawn-err").unwrap().finished_at.is_none() {
        tokio::task::yield_now().await;
    }
    let failed = store.view("spawn-err").unwrap();
    assert_eq!(failed.status, Status::Failed);
    assert_eq!(failed.error.unwrap().code, "tool-failed");
    assert!(store.runner_health().is_ok());

    store
        .submit(
            identity("k2"),
            "killed-137".into(),
            tool.clone(),
            nesvor_job(),
            dir.path().join("jobs/killed-137"),
        )
        .unwrap();
    while store.view("killed-137").unwrap().finished_at.is_none() {
        tokio::task::yield_now().await;
    }
    let killed = store.view("killed-137").unwrap();
    assert_eq!(killed.status, Status::Failed);
    let err = killed.error.unwrap();
    assert_eq!(err.code, "tool-failed");
    assert!(
        err.message.contains("exited with status 137"),
        "{}",
        err.message
    );
    assert!(err.message.contains("SIGKILL"), "{}", err.message);
    assert!(err.message.contains("memory limit"), "{}", err.message);
    assert!(
        err.message.contains("stopped externally"),
        "{}",
        err.message
    );
    assert!(store.runner_health().is_ok());
    store.shutdown().await;

    // Non-Docker runner: status 137 keeps plain message with no Docker memory hint.
    let native_dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(native_dir.path().join("jobs/native-137/out")).unwrap();
    let native = JobStore::new(
        Arc::new(FixedRunner {
            kind: RunnerKind::Native,
            outcome: Mutex::new(vec![Ok(RunOutcome::Exited(137))]),
        }),
        crate::tools::registry(),
        options(native_dir.path()),
    );
    native.start(Duration::from_secs(60));
    native
        .submit(
            identity("k3"),
            "native-137".into(),
            tool,
            nesvor_job(),
            native_dir.path().join("jobs/native-137"),
        )
        .unwrap();
    while native.view("native-137").unwrap().finished_at.is_none() {
        tokio::task::yield_now().await;
    }
    let native_err = native.view("native-137").unwrap().error.unwrap();
    assert_eq!(native_err.message, "nesvor exited with status 137");
    native.shutdown().await;
}

#[tokio::test]
async fn histo2mri_reports_uncaught_python_traceback_in_job_error() {
    struct LogRunner(Vec<String>);
    impl Runner for LogRunner {
        fn kind(&self) -> RunnerKind {
            RunnerKind::Simulate
        }
        fn paths(&self, _dir: &Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }
        fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
            let lines = self.0.clone();
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                for line in lines {
                    let _ = context.lines.send(line);
                }
                Ok(RunOutcome::Exited(1))
            })
        }
    }

    async fn run_histo2mri(lines: &[&str]) -> String {
        let dir = tempfile::tempdir().unwrap();
        let job_dir = dir.path().join("jobs/h1");
        std::fs::create_dir_all(job_dir.join("out")).unwrap();
        let tools = crate::tools::registry();
        let histo2mri = crate::tools::find(&tools, "histo2mri").unwrap();
        let store = JobStore::new(
            Arc::new(LogRunner(lines.iter().map(|s| (*s).to_string()).collect())),
            tools,
            options(dir.path()),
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
                "h1".into(),
                histo2mri,
                job,
                job_dir,
            )
            .unwrap();
        while store.view("h1").unwrap().finished_at.is_none() {
            tokio::task::yield_now().await;
        }
        let view = store.view("h1").unwrap();
        assert_eq!(view.status, Status::Failed);
        let error = view.error.unwrap();
        assert_eq!(error.code, "tool-failed");
        store.shutdown().await;
        error.message
    }

    let oom = run_histo2mri(&[
        "[16/19] Curved-sheet refinement",
        "Traceback (most recent call last):",
        "  File \"/opt/histo2mri/venv/bin/histo2mri\", line 8, in <module>",
        "    sys.exit(main())",
        "  File \"/opt/histo2mri/venv/lib/python3.11/site-packages/histo2mri/cli.py\", line 91, in main",
        "    run_register(args)",
        "  File \"/opt/histo2mri/venv/lib/python3.11/site-packages/histo2mri/pipeline.py\", line 310, in run_register",
        "    refine_sheet(ctx)",
        "  File \"/opt/histo2mri/venv/lib/python3.11/site-packages/histo2mri/refine.py\", line 142, in refine_sheet",
        "    loss = compute_loss(grid, mri)",
        "           ^^^^^^^^^^^^^^^^^^^^^^^",
        "  File \"/opt/histo2mri/venv/lib/python3.11/site-packages/torch/nn/functional.py\", line 4296, in grid_sample",
        "    return torch.grid_sampler(input, grid, mode_enum, padding_mode_enum, align_corners)",
        "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB.",
    ])
    .await;
    assert_eq!(
        oom,
        "histo2mri exited with status 1: torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB"
    );

    let ort = run_histo2mri(&[
        "ValueError: optional preprocessing failed",
        "Recovered using fallback",
        "onnxruntime.capi.onnxruntime_pybind11_state.InvalidArgument: invalid input",
    ])
    .await;
    assert_eq!(
        ort,
        "histo2mri exited with status 1: onnxruntime.capi.onnxruntime_pybind11_state.InvalidArgument: invalid input"
    );
}
