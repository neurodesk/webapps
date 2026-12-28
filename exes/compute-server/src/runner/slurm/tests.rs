//! The Slurm runner end to end: an in-process single-owner server with the
//! fake project tool, against fake Slurm commands first on the runner's `PATH`.

use std::path::Path;
use std::time::Duration;

use reqwest::StatusCode;
use serde_json::{json, Value};

use super::fake::FakeSlurm;
use super::{SlurmConfig, SlurmSettings, SlurmTimings};
use crate::config::RunnerKind;
use crate::roots::DataRoot;
use crate::test_support::Harness;
use crate::tools::fake;

fn timings() -> SlurmTimings {
    SlurmTimings {
        poll: Duration::from_millis(40),
        sacct_margin: Duration::from_secs(300),
        retry_window: Duration::from_secs(2),
        marker_grace: Duration::from_millis(300),
        unavailable_after: Duration::from_millis(200),
        tail: Duration::from_millis(20),
        command_timeout: Duration::from_secs(5),
    }
}

/// The cluster's configuration; `cpu` names its CPU profile, the import default.
fn slurm_config(base: &Path, cpu: &str) -> SlurmConfig {
    let image = base.join("relion.sif");
    std::fs::write(&image, "not really a SIF").unwrap();
    let sha = crate::api::hex_digest(ring::digest::digest(
        &ring::digest::SHA256,
        b"not really a SIF",
    ));
    // The relion tool refuses to start unless every one of its commands has a default.
    let mut defaults: serde_json::Map<String, serde_json::Value> =
        crate::tools::relion::spec::relion_commands()
            .iter()
            .map(|command| (command.to_string(), json!(cpu)))
            .collect();
    defaults.insert("process".into(), json!("gpu-2"));
    SlurmConfig::parse(
        &json!({
            "apptainer": "/usr/bin/apptainer",
            "image": { "path": image, "sha256": sha },
            "scratch": "$TMPDIR",
            "profiles": {
                cpu: { "cpus": 4, "gpus": 0, "memory": "8G", "time": "01:00:00" },
                "gpu-2": { "partition": "gpu", "account": "lab", "cpus": 8, "gpus": 2, "memory": "32G", "time": "02:00:00" }
            },
            "defaults": defaults
        })
        .to_string(),
    )
    .unwrap()
}

/// Configures a Slurm-mode server with a `facility` root and fake Slurm.
fn configure(config: &mut crate::config::ServeConfig, base: &Path, parallel: usize) {
    let fake = FakeSlurm::new(&base.join("slurm"));
    let root = base.join("facility");
    std::fs::create_dir_all(root.join("grid3")).unwrap();
    std::fs::write(root.join("grid3/a.tiff"), "a").unwrap();
    let slurm = slurm_config(base, "cpu");
    config.runner = RunnerKind::Slurm;
    config.parallel = parallel;
    config.profiles = slurm.profiles.clone();
    config.data_roots = vec![DataRoot::parse(&format!("facility={}", root.display())).unwrap()];
    config.slurm = Some(SlurmSettings {
        config: slurm,
        config_path: Some(base.join("slurm.json")),
        timings: timings(),
        path: Some(fake.path()),
        user: "tester".into(),
    });
}

async fn cluster(parallel: usize) -> (Harness, FakeSlurm) {
    let harness = Harness::start(|config, base| configure(config, base, parallel)).await;
    let fake = FakeSlurm::new(&harness.data_dir.path().join("slurm"));
    (harness, fake)
}

fn import(project: &str) -> Value {
    json!({
        "tool": fake::ID,
        "command": "import",
        "project": project,
        "data": { "root": "facility", "path": "grid3", "pattern": "*.tiff" },
    })
}

/// Waits until the job satisfies `done`.
async fn until(harness: &Harness, id: &str, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let job = harness.json(&format!("/api/v1/jobs/{id}")).await;
        if done(&job) {
            return job;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "job {id} stuck: {job}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Submits an import and waits until Slurm has accepted it.
async fn accepted(
    harness: &Harness,
    fake: &FakeSlurm,
    project: &str,
) -> (String, String, std::path::PathBuf) {
    let id = harness.accepted(&import(project)).await;
    let job = until(harness, &id, |job| !job["scheduler"].is_null()).await;
    let slurm_id = job["scheduler"]["id"].as_str().unwrap().to_string();
    assert_eq!(fake.id_of(&id).as_deref(), Some(slurm_id.as_str()));
    let dir = harness
        .data()
        .join("projects")
        .join(project)
        .join(job["directory"].as_str().unwrap());
    (id, slurm_id, dir)
}

fn succeed(fake: &FakeSlurm, slurm_id: &str, dir: &Path) {
    std::fs::write(dir.join("out.star"), "data_\n").unwrap();
    std::fs::write(dir.join(super::SUCCESS_MARKER), "").unwrap();
    fake.finish(slurm_id, "COMPLETED", "0:0");
}

async fn listed_job(harness: &Harness, id: &str) -> Value {
    let body = harness.json("/api/v1/jobs").await;
    body["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|job| job["id"] == id)
        .cloned()
        .unwrap_or_else(|| panic!("job {id} missing from GET /api/v1/jobs: {body}"))
}

fn persisted_record(harness: &Harness, id: &str) -> Value {
    let path = harness.data().join("jobs").join(id).join("job.json");
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

fn is_queue_message(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.starts_with("Waiting in the cluster queue"))
}

#[tokio::test]
async fn startup_checks_info_and_refusals() {
    let (mut harness, fake) = cluster(4).await;
    let calls = fake.calls();
    for command in super::commands::COMMANDS {
        assert!(calls.contains(&format!("{command} --version")), "{calls:?}");
    }
    assert!(calls
        .iter()
        .any(|call| call.starts_with("sacct -u tester -S ")));
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.starts_with("sbatch --test-only"))
            .count(),
        2
    );
    assert!(harness.data().join("image-verified.json").exists());
    let info = harness.json("/api/v1/info").await;
    assert_eq!(info["runner"], "slurm");
    assert_eq!(
        info["features"],
        json!(["projects", "dataRoots", "scheduler"])
    );
    assert_eq!(
        info["profiles"],
        json!([
            { "name": "cpu", "summary": "4 CPUs, 8G, 01:00:00" },
            { "name": "gpu-2", "summary": "2 GPUs, 8 CPUs, 32G, 02:00:00" }
        ])
    );
    let tools: Vec<&str> = info["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["id"].as_str().unwrap())
        .collect();
    assert_eq!(tools, vec![crate::tools::relion::ID, fake::ID]);
    harness.stop().await;

    fake.mode("test_only_fail", Some(""));
    let error = harness.boot().await.err().unwrap().to_string();
    assert!(error.contains("--test-only refuses profile"), "{error}");
    assert!(
        error.contains("slurm.json") && error.contains("edit ") && !error.contains("delete"),
        "{error}"
    );
    fake.mode("test_only_fail", None);

    let mut wrong = harness.config.clone();
    if let Some(slurm) = wrong.slurm.as_mut() {
        slurm.config.image_sha256 = "0".repeat(64);
    }
    let tools = crate::tools::available(&wrong, crate::test_support::tools());
    let error = crate::server::start_with_tools(wrong, tools)
        .await
        .err()
        .unwrap();
    assert!(error.to_string().contains("SHA-256"), "{error}");

    for (change, message) in [
        (
            Box::new(|config: &mut crate::config::ServeConfig| config.listen = "0.0.0.0:0".into())
                as Box<dyn Fn(&mut crate::config::ServeConfig)>,
            "loopback",
        ),
        (
            Box::new(|config| config.single_owner = false),
            "--single-owner",
        ),
        (Box::new(|config| config.slurm = None), "--slurm-config"),
    ] {
        let mut config = harness.config.clone();
        change(&mut config);
        let error = crate::server::validate(&config, &[])
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains(message), "{error}");
    }
    harness.boot().await.unwrap();
    harness.stop().await;
}

#[tokio::test]
async fn a_job_runs_through_pending_running_and_success() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("slurm").await;
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    let job = until(&harness, &id, |job| {
        job["message"] == "Waiting in the cluster queue (Priority)"
    })
    .await;
    assert_eq!(job["status"], "queued");
    assert_eq!(job["position"], 0);
    assert_eq!(job["scheduler"]["state"], "PENDING");
    assert_eq!(job["message"], "Waiting in the cluster queue (Priority)");
    let script = std::fs::read_to_string(dir.join("job.sbatch")).unwrap();
    assert_eq!(script, fake.kept(&slurm_id, "script"));
    assert!(script.contains(&format!("#SBATCH --job-name=nd-{id}\n")));
    assert!(script.contains(&format!("#SBATCH --output={}/run.out\n", dir.display())));
    assert!(script.contains("#SBATCH --cpus-per-task=4\n"));
    assert!(script.contains(":/data/facility:ro'"));
    assert!(script.contains("\nrun 'fake_relion' '--o' 'Import/job001/'"));
    assert!(fake.calls().iter().any(|call| call
        == &format!(
            "sbatch --parsable --job-name nd-{id} {}/job.sbatch",
            dir.display()
        )));

    fake.queue(&slurm_id, "RUNNING", None);
    let job = harness.wait_status(&id, "running").await;
    assert_eq!(job["scheduler"]["state"], "RUNNING");
    assert!(
        job["message"].is_null(),
        "stale queue message while running: {job}"
    );
    assert!(job["startedAt"].is_string());
    std::fs::write(dir.join("run.out"), "progress 0.25\nhello from the node\n").unwrap();
    std::fs::write(dir.join("run.err"), "ERROR not really\n").unwrap();
    let job = until(&harness, &id, |job| job["progress"] == 0.25).await;
    assert_eq!(job["stage"], "Fake");
    succeed(&fake, &slurm_id, &dir);
    let job = harness.wait_status(&id, "succeeded").await;
    assert_eq!(job["scheduler"]["state"], "COMPLETED");
    assert!(
        !is_queue_message(&job["message"]) && job["message"].is_string(),
        "expected preserved log message: {job}"
    );
    let listed = listed_job(&harness, &id).await;
    assert_eq!(listed["scheduler"]["state"], "COMPLETED");
    assert_eq!(listed["message"], job["message"]);
    let record = persisted_record(&harness, &id);
    assert_eq!(record["view"]["scheduler"]["state"], "COMPLETED");
    assert_eq!(record["view"]["message"], job["message"]);
    let names: Vec<&str> = job["outputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|output| output["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        vec![
            "Import/job001/RELION_JOB_EXIT_SUCCESS",
            "Import/job001/job.sbatch",
            "Import/job001/out.star",
            "Import/job001/run.err",
            "Import/job001/run.out",
        ]
    );
    let events = harness
        .get(&format!("/api/v1/jobs/{id}/events"))
        .await
        .text()
        .await
        .unwrap();
    assert!(events.contains("hello from the node"));
    assert!(events.contains("\"level\":\"error\""));
    assert!(fake.cancelled().is_empty());
    harness.stop().await;
}

#[tokio::test]
async fn every_terminal_state_maps_as_the_adr_says() {
    let (mut harness, fake) = cluster(16).await;
    let project = harness.project("states").await;
    struct Case {
        slurm: &'static str,
        exit: &'static str,
        marker: Option<&'static str>,
        out: bool,
        status: &'static str,
        code: Option<&'static str>,
        message: &'static str,
    }
    let cases = [
        Case {
            slurm: "COMPLETED",
            exit: "0:0",
            marker: Some(super::SUCCESS_MARKER),
            out: true,
            status: "succeeded",
            code: None,
            message: "",
        },
        Case {
            slurm: "COMPLETED",
            exit: "0:0",
            marker: Some(super::FAILURE_MARKER),
            out: true,
            status: "failed",
            code: Some("tool-failed"),
            message: super::FAILURE_MARKER,
        },
        Case {
            slurm: "COMPLETED",
            exit: "0:0",
            marker: None,
            out: true,
            status: "failed",
            code: Some("tool-failed"),
            message: "no RELION_JOB_EXIT_SUCCESS",
        },
        Case {
            slurm: "COMPLETED",
            exit: "0:0",
            marker: Some(super::SUCCESS_MARKER),
            out: false,
            status: "failed",
            code: Some("tool-failed"),
            message: "did not write out.star",
        },
        Case {
            slurm: "CANCELLED",
            exit: "0:15",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "CANCELLED (exit 0:15)",
        },
        Case {
            slurm: "FAILED",
            exit: "1:0",
            marker: Some(super::FAILURE_MARKER),
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "FAILED (exit 1:0)",
        },
        Case {
            slurm: "TIMEOUT",
            exit: "0:15",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "TIMEOUT (exit 0:15)",
        },
        Case {
            slurm: "OUT_OF_MEMORY",
            exit: "0:125",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "OUT_OF_MEMORY (exit 0:125)",
        },
        Case {
            slurm: "NODE_FAIL",
            exit: "0:0",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "NODE_FAIL",
        },
        Case {
            slurm: "PREEMPTED",
            exit: "0:0",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "PREEMPTED",
        },
        Case {
            slurm: "BOOT_FAIL",
            exit: "0:0",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "BOOT_FAIL",
        },
        Case {
            slurm: "DEADLINE",
            exit: "0:0",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "DEADLINE",
        },
        Case {
            slurm: "REVOKED",
            exit: "0:0",
            marker: None,
            out: false,
            status: "failed",
            code: Some("scheduler-failed"),
            message: "REVOKED",
        },
    ];
    let mut jobs = Vec::new();
    for case in &cases {
        jobs.push(accepted(&harness, &fake, &project).await);
        let (_, slurm_id, dir) = jobs.last().unwrap();
        fake.queue(slurm_id, "RUNNING", None);
        if case.out {
            std::fs::write(dir.join("out.star"), "data_\n").unwrap();
        }
        if let Some(marker) = case.marker {
            std::fs::write(dir.join(marker), "").unwrap();
        }
    }
    for ((_, slurm_id, _), case) in jobs.iter().zip(&cases) {
        fake.finish(slurm_id, case.slurm, case.exit);
    }
    let fallback = accepted(&harness, &fake, &project).await;
    std::fs::write(fallback.2.join("out.star"), "data_\n").unwrap();
    std::fs::write(fallback.2.join(super::SUCCESS_MARKER), "").unwrap();
    fake.control(&fallback.1, "COMPLETED", "0:0");
    fake.leave_queue(&fallback.1);
    let lost = accepted(&harness, &fake, &project).await;
    fake.leave_queue(&lost.1);
    for ((id, _, _), case) in jobs.iter().zip(&cases) {
        let job = until(&harness, id, |job| {
            ["succeeded", "failed", "cancelled"].contains(&job["status"].as_str().unwrap())
        })
        .await;
        assert_eq!(job["status"], case.status, "{} {job}", case.slurm);
        assert_eq!(
            job["scheduler"]["state"], case.slurm,
            "{} {job}",
            case.slurm
        );
        assert!(
            !is_queue_message(&job["message"]),
            "stale queue message for {} {job}",
            case.slurm
        );
        assert_eq!(
            job["error"]["code"].as_str(),
            case.code,
            "{} {job}",
            case.slurm
        );
        let message = job["error"]["message"].as_str().unwrap_or("");
        assert!(message.contains(case.message), "{}: {message}", case.slurm);
        let listed = listed_job(&harness, id).await;
        assert_eq!(
            listed["scheduler"]["state"], case.slurm,
            "{} {listed}",
            case.slurm
        );
        assert_eq!(
            persisted_record(&harness, id)["view"]["scheduler"]["state"],
            case.slurm,
            "{}",
            case.slurm
        );
    }
    let job = harness.wait_status(&fallback.0, "succeeded").await;
    assert_eq!(job["scheduler"]["state"], "COMPLETED");
    assert!(!is_queue_message(&job["message"]));
    let job = harness.wait_status(&lost.0, "failed").await;
    assert_eq!(job["error"]["code"], "scheduler-lost");
    assert_eq!(job["scheduler"]["id"], lost.1.as_str());
    assert_eq!(job["scheduler"]["state"], "UNKNOWN");
    assert!(!is_queue_message(&job["message"]));
    assert_eq!(
        persisted_record(&harness, &lost.0)["view"]["scheduler"]["state"],
        "UNKNOWN"
    );
    assert!(fake.cancelled().is_empty());
    harness.stop().await;
}

#[tokio::test]
async fn a_pending_job_can_finish_during_restart_without_a_running_report() {
    let (mut harness, fake) = cluster(1).await;
    let project = harness.project("fast").await;
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    // A change of state persists the pending reason before shutdown.
    fake.queue(&slurm_id, "CONFIGURING", Some("Resources"));
    until(&harness, &id, |job| {
        job["message"] == "Waiting in the cluster queue (Resources)"
    })
    .await;
    harness.stop().await;
    std::fs::write(dir.join("run.out"), "import complete\n").unwrap();
    succeed(&fake, &slurm_id, &dir);
    harness.boot().await.unwrap();
    let job = harness.wait_status(&id, "succeeded").await;
    assert_eq!(job["message"], "import complete");
    assert_eq!(job["scheduler"]["state"], "COMPLETED");
    harness.restart().await;
    let listed = listed_job(&harness, &id).await;
    assert_eq!(listed["scheduler"], job["scheduler"]);
    assert_eq!(listed["message"], job["message"]);
    harness.stop().await;
}

#[tokio::test]
async fn recovery_discards_stale_slurm_metadata_from_older_servers() {
    let (mut harness, fake) = cluster(1).await;
    let project = harness.project("upgrade").await;
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    fake.queue(&slurm_id, "RUNNING", None);
    harness.wait_status(&id, "running").await;
    harness.stop().await;
    let path = harness.data().join("jobs").join(&id).join("job.json");
    let mut record = persisted_record(&harness, &id);
    record["view"]["message"] = json!("Waiting in the cluster queue (Priority)");
    std::fs::write(&path, record.to_string()).unwrap();
    succeed(&fake, &slurm_id, &dir);
    harness.boot().await.unwrap();
    let job = harness.wait_status(&id, "succeeded").await;
    assert!(job["message"].is_null());
    assert_eq!(job["scheduler"]["state"], "COMPLETED");
    harness.stop().await;

    let mut record = persisted_record(&harness, &id);
    record["view"]["message"] = json!("Waiting in the cluster queue");
    record["view"]["scheduler"]["state"] = json!("PENDING");
    std::fs::write(&path, record.to_string()).unwrap();
    harness.boot().await.unwrap();
    let job = listed_job(&harness, &id).await;
    assert!(job["message"].is_null());
    assert_eq!(job["scheduler"]["state"], "UNKNOWN");
    assert_eq!(job["status"], "succeeded");
    harness.stop().await;
}

#[tokio::test]
async fn cancelling_pending_jobs_waits_for_accounting() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("cancel").await;
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    std::fs::write(dir.join("run.out"), "progress 0.25\n").unwrap();
    until(&harness, &id, |job| is_queue_message(&job["message"])).await;
    let pending = until(&harness, &id, |job| job["progress"] == 0.25).await;
    assert!(is_queue_message(&pending["message"]));
    fake.mode("scancel_noop", Some(""));
    let response = harness.post(&format!("/api/v1/jobs/{id}/cancel")).await;
    assert_eq!(response.status(), StatusCode::OK);
    until(&harness, &id, |_| {
        fake.cancelled() == vec![slurm_id.clone()]
    })
    .await;
    let job = harness.json(&format!("/api/v1/jobs/{id}")).await;
    assert_eq!(job["status"], "cancelling");
    assert_eq!(
        harness.delete(&format!("/api/v1/jobs/{id}")).await.status(),
        StatusCode::CONFLICT
    );
    std::fs::write(dir.join("run.err"), "final log line\n").unwrap();
    until(&harness, &id, |job| job["message"] == "final log line").await;
    fake.finish(&slurm_id, "CANCELLED", "0:15");
    let job = harness.wait_status(&id, "cancelled").await;
    assert_eq!(job["message"], "final log line");
    assert_eq!(job["scheduler"]["state"], "CANCELLED");
    assert_eq!(
        persisted_record(&harness, &id)["view"]["scheduler"]["state"],
        "CANCELLED"
    );
    assert_eq!(
        harness.delete(&format!("/api/v1/jobs/{id}")).await.status(),
        StatusCode::NO_CONTENT
    );

    fake.mode("scancel_noop", None);
    let (running, slurm_id, _) = accepted(&harness, &fake, &project).await;
    fake.queue(&slurm_id, "RUNNING", None);
    harness.wait_status(&running, "running").await;
    harness
        .post(&format!("/api/v1/jobs/{running}/cancel"))
        .await;
    let job = harness.wait_status(&running, "cancelled").await;
    assert_eq!(job["scheduler"]["state"], "CANCELLED");
    assert!(!is_queue_message(&job["message"]));
    harness.stop().await;
}

#[tokio::test]
async fn a_failing_scancel_is_retried_once_per_poll() {
    let poll = Duration::from_millis(100);
    let mut harness = Harness::start(|config, base| {
        configure(config, base, 4);
        config.slurm.as_mut().unwrap().timings.poll = poll;
    })
    .await;
    let fake = FakeSlurm::new(&harness.data_dir.path().join("slurm"));
    let project = harness.project("cancel-retry").await;
    let (id, slurm_id, _) = accepted(&harness, &fake, &project).await;
    fake.queue(&slurm_id, "RUNNING", None);
    harness.wait_status(&id, "running").await;
    fake.mode("scancel_fail", Some(""));
    let before_cancel = std::time::Instant::now();
    harness.post(&format!("/api/v1/jobs/{id}/cancel")).await;
    // Wait for retries rather than a fixed duration; check the throttle rate against real elapsed time.
    until(&harness, &id, |_| fake.cancelled().len() >= 3).await;
    let elapsed = before_cancel.elapsed();
    let attempts = fake.cancelled().len();
    assert!(
        elapsed >= 2 * poll,
        "{attempts} scancel calls finished in {elapsed:?} (< 2 * poll {:?})",
        poll
    );
    let max_allowed = (elapsed.as_millis() / poll.as_millis()) as usize + 2;
    assert!(
        attempts <= max_allowed,
        "{attempts} scancel calls in {elapsed:?} (limit {max_allowed})"
    );
    fake.mode("scancel_fail", None);
    harness.wait_status(&id, "cancelled").await;
    harness.stop().await;
}

#[tokio::test]
async fn lost_sbatch_answers_are_reconciled_by_name() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("lost").await;
    fake.mode("sbatch", Some("lose"));
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    assert!(fake
        .calls()
        .iter()
        .any(|call| call
            == &format!("squeue --me --states=all --noheader --name nd-{id} --format=%i")));
    succeed(&fake, &slurm_id, &dir);
    harness.wait_status(&id, "succeeded").await;

    fake.mode("initial_queue", Some("none"));
    fake.mode("unaccounted", Some(""));
    let delayed = harness.accepted(&import(&project)).await;
    let squeue_query = format!("squeue --me --states=all --noheader --name nd-{delayed} ");
    // Wait until a second squeue lookup starts, proving round 1 of squeue+sacct returned empty
    // without prematurely concluding absence.
    until(&harness, &delayed, |_| {
        fake.id_of(&delayed).is_some()
            && fake
                .calls()
                .iter()
                .filter(|call| call.starts_with(&squeue_query))
                .count()
                >= 2
    })
    .await;
    let job = harness.json(&format!("/api/v1/jobs/{delayed}")).await;
    assert_eq!(job["status"], "queued");
    assert!(job["scheduler"].is_null());
    let slurm_id = fake.id_of(&delayed).unwrap();
    fake.accounted(&slurm_id, true);
    fake.account(&slurm_id, "PENDING", "0:0");
    let job = until(&harness, &delayed, |job| !job["scheduler"].is_null()).await;
    assert_eq!(job["scheduler"]["id"], slurm_id.as_str());
    fake.control(&slurm_id, "COMPLETED", "0:0");
    let dir = harness
        .data()
        .join("projects")
        .join(&project)
        .join(job["directory"].as_str().unwrap());
    succeed(&fake, &slurm_id, &dir);
    harness.wait_status(&delayed, "succeeded").await;

    let never = harness.accepted(&import(&project)).await;
    until(&harness, &never, |_| fake.id_of(&never).is_some()).await;
    let job = harness.wait_status(&never, "failed").await;
    assert_eq!(job["error"]["code"], "interrupted");
    assert_eq!(
        fake.calls()
            .iter()
            .filter(|call| call.starts_with("sbatch --parsable"))
            .count(),
        3
    );
    harness.stop().await;
}

#[tokio::test]
async fn sbatch_unknown_error_is_shown_while_reconciling_and_when_absent() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("unknown-msg").await;
    fake.mode("sbatch", Some("lose_header"));
    fake.mode("initial_queue", Some("none"));
    fake.mode("unaccounted", Some(""));

    let id = harness.accepted(&import(&project)).await;
    let while_checking = until(&harness, &id, |job| {
        job["message"]
            .as_str()
            .is_some_and(|m| m.contains("Header lengths are longer than data received"))
    })
    .await;
    assert_eq!(while_checking["status"], "queued");
    assert!(while_checking["scheduler"].is_null());

    let ended = harness.wait_status(&id, "failed").await;
    assert_eq!(ended["error"]["code"], "interrupted");
    let error_msg = ended["error"]["message"].as_str().unwrap_or("");
    assert!(
        error_msg.contains("Header lengths are longer than data received"),
        "expected Slurm message in final error, got: {error_msg}"
    );
    harness.stop().await;
}

#[tokio::test]
async fn plugin_stderr_before_timeout_still_adopts_single_submission() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("plugin-noise").await;
    fake.mode("sbatch", Some("lose_plugin_noise"));

    let id = harness.accepted(&import(&project)).await;
    let job = until(&harness, &id, |job| !job["scheduler"].is_null()).await;
    let slurm_id = job["scheduler"]["id"].as_str().unwrap().to_string();
    assert_eq!(fake.id_of(&id).as_deref(), Some(slurm_id.as_str()));
    let dir = harness
        .data()
        .join("projects")
        .join(&project)
        .join(job["directory"].as_str().unwrap());
    succeed(&fake, &slurm_id, &dir);
    harness.wait_status(&id, "succeeded").await;

    assert_eq!(
        fake.calls()
            .iter()
            .filter(|call| call.starts_with("sbatch --parsable"))
            .count(),
        1,
        "expected exactly one sbatch submission"
    );
    harness.stop().await;
}

#[tokio::test]
async fn a_job_accepted_before_midnight_is_found_after_it() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("midnight").await;
    fake.mode("sbatch", Some("lose"));
    fake.mode("initial_queue", Some("none"));
    let tomorrow = chrono::Local::now().date_naive() + chrono::Days::new(1);
    fake.today(&format!("{tomorrow}T00:00:00"));
    let id = harness.accepted(&import(&project)).await;
    let job = until(&harness, &id, |job| !job["scheduler"].is_null()).await;
    let slurm_id = job["scheduler"]["id"].as_str().unwrap().to_string();
    let lookup = fake
        .calls()
        .into_iter()
        .find(|call| call.starts_with(&format!("sacct -u tester --name nd-{id} -S ")))
        .unwrap();
    let start = lookup
        .split(" -S ")
        .nth(1)
        .unwrap()
        .split(' ')
        .next()
        .unwrap()
        .to_string();
    let submitted = fake.kept(&slurm_id, "submitted");
    assert!(start.as_str() < submitted.trim(), "{start} vs {submitted}");
    let dir = harness
        .data()
        .join("projects")
        .join(&project)
        .join(job["directory"].as_str().unwrap());
    succeed(&fake, &slurm_id, &dir);
    harness.wait_status(&id, "succeeded").await;
    harness.stop().await;
}

#[tokio::test]
async fn cancelling_while_submitting_resolves_after_reconciliation() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("submitting").await;
    fake.mode("sbatch", Some("lose"));
    fake.mode("initial_queue", Some("none"));
    fake.mode("unaccounted", Some(""));
    let found = harness.accepted(&import(&project)).await;
    until(&harness, &found, |_| fake.id_of(&found).is_some()).await;
    harness.post(&format!("/api/v1/jobs/{found}/cancel")).await;
    let job = harness.json(&format!("/api/v1/jobs/{found}")).await;
    assert_eq!(job["status"], "cancelling");
    let record: Value = serde_json::from_slice(
        &std::fs::read(harness.data().join("jobs").join(&found).join("job.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(record["cancel_requested"], true);
    let slurm_id = fake.id_of(&found).unwrap();
    fake.accounted(&slurm_id, true);
    fake.queue(&slurm_id, "PENDING", Some("Priority"));
    harness.wait_status(&found, "cancelled").await;
    assert_eq!(fake.cancelled(), vec![slurm_id]);

    let absent = harness.accepted(&import(&project)).await;
    until(&harness, &absent, |_| fake.id_of(&absent).is_some()).await;
    harness.post(&format!("/api/v1/jobs/{absent}/cancel")).await;
    let job = harness.wait_status(&absent, "cancelled").await;
    assert!(job["error"].is_null());
    assert_eq!(fake.cancelled().len(), 1);
    harness.stop().await;
}

#[tokio::test]
async fn a_crash_between_sbatch_and_saving_the_id_is_reconciled() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("crash").await;
    fake.mode("sbatch", Some("hang"));
    let id = harness.accepted(&import(&project)).await;
    until(&harness, &id, |_| fake.id_of(&id).is_some()).await;
    let record_path = harness.data().join("jobs").join(&id).join("job.json");
    let record: Value = serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
    assert_eq!(record["state"], "submitting");
    assert!(record["submitted_at"].is_string());
    assert!(record["view"]["scheduler"].is_null());
    harness.stop().await;
    fake.mode("sbatch", None);
    harness.boot().await.unwrap();
    let job = until(&harness, &id, |job| !job["scheduler"].is_null()).await;
    let slurm_id = fake.id_of(&id).unwrap();
    assert_eq!(job["scheduler"]["id"], slurm_id.as_str());
    let dir = harness
        .data()
        .join("projects")
        .join(&project)
        .join(job["directory"].as_str().unwrap());
    succeed(&fake, &slurm_id, &dir);
    harness.wait_status(&id, "succeeded").await;
    assert_eq!(fake.ids().len(), 1);
    assert_eq!(
        fake.calls()
            .iter()
            .filter(|call| call.starts_with("sbatch --parsable"))
            .count(),
        1
    );
    harness.stop().await;
}

#[tokio::test]
async fn shutdown_detaches_and_restart_reattaches() {
    let (mut harness, fake) = cluster(1).await;
    let project = harness.project("restart").await;
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    let waiting = harness.accepted(&import(&project)).await;
    let job = harness.json(&format!("/api/v1/jobs/{waiting}")).await;
    assert_eq!(job["position"], 1);
    assert!(job["scheduler"].is_null());
    fake.queue(&slurm_id, "RUNNING", None);
    harness.wait_status(&id, "running").await;
    std::fs::write(dir.join("run.out"), "first line before restart\n").unwrap();
    until(&harness, &id, |job| {
        job["message"] == "first line before restart"
    })
    .await;
    harness.stop().await;
    assert!(fake.cancelled().is_empty());
    assert_eq!(fake.ids(), vec![slurm_id.clone()]);
    assert!(!harness.data().join(crate::instance::INSTANCE_LOCK).exists());
    std::fs::write(
        dir.join("run.out"),
        "first line before restart\nsecond line after\n",
    )
    .unwrap();
    harness.boot().await.unwrap();
    let job = harness.json(&format!("/api/v1/jobs/{id}")).await;
    assert_eq!(job["status"], "running");
    assert_eq!(job["scheduler"]["id"], slurm_id.as_str());
    until(&harness, &id, |job| job["message"] == "second line after").await;
    let events = harness.get(&format!("/api/v1/jobs/{id}/events")).await;
    let reader = tokio::spawn(events.text());
    let job = harness.json(&format!("/api/v1/jobs/{waiting}")).await;
    assert_eq!(job["status"], "queued");
    assert!(
        job["scheduler"].is_null(),
        "parallel 1 holds the second job"
    );
    succeed(&fake, &slurm_id, &dir);
    let job = harness.wait_status(&id, "succeeded").await;
    assert_eq!(job["scheduler"]["state"], "COMPLETED");
    let text = tokio::time::timeout(Duration::from_secs(10), reader)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(text.contains("first line before restart"));
    assert!(text.contains("second line after"));
    let job = until(&harness, &waiting, |job| !job["scheduler"].is_null()).await;
    assert_eq!(job["directory"], "Import/job002");
    harness.stop().await;
}

#[tokio::test]
async fn reattaching_does_not_depend_on_the_launch_profiles() {
    let (mut harness, fake) = cluster(1).await;
    let project = harness.project("renamed profile").await;
    let (id, slurm_id, dir) = accepted(&harness, &fake, &project).await;
    fake.queue(&slurm_id, "RUNNING", None);
    harness.wait_status(&id, "running").await;
    harness.stop().await;
    let slurm = slurm_config(harness.data_dir.path(), "cpu-renamed");
    harness.config.profiles = slurm.profiles.clone();
    harness.config.slurm.as_mut().unwrap().config = slurm;
    harness.boot().await.unwrap();
    let job = harness.json(&format!("/api/v1/jobs/{id}")).await;
    assert_eq!(job["status"], "running", "{job}");
    assert!(job["error"].is_null(), "{job}");
    assert_eq!(
        harness.delete(&format!("/api/v1/jobs/{id}")).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        harness
            .delete(&format!("/api/v1/projects/{project}"))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    succeed(&fake, &slurm_id, &dir);
    harness.wait_status(&id, "succeeded").await;
    assert_eq!(
        harness
            .delete(&format!("/api/v1/projects/{project}"))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    harness.stop().await;
}

#[tokio::test]
async fn persistent_polling_failures_refuse_new_submissions() {
    let (mut harness, fake) = cluster(4).await;
    let project = harness.project("unavailable").await;
    let (id, _, _) = accepted(&harness, &fake, &project).await;
    fake.mode("squeue_fail", Some(""));
    // Wait for the poller to see the failures rather than for a fixed time.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let response = loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let response = harness.submit(&import(&project), &[]).await;
        if response.status() == StatusCode::SERVICE_UNAVAILABLE
            || tokio::time::Instant::now() > deadline
        {
            break response;
        }
    };
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "runner-unavailable");
    let job = harness.json(&format!("/api/v1/jobs/{id}")).await;
    assert_eq!(job["status"], "queued");
    assert_eq!(job["scheduler"]["state"], "PENDING");
    fake.mode("squeue_fail", None);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let status = harness.submit(&import(&project), &[]).await.status();
        if status == StatusCode::ACCEPTED {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "submissions stay refused: {status}"
        );
    }
    harness.stop().await;
}

#[tokio::test]
async fn one_instance_per_data_directory() {
    let (mut harness, _fake) = cluster(1).await;
    let lock = harness.data().join(crate::instance::INSTANCE_LOCK);
    let holder: Value = serde_json::from_slice(&std::fs::read(&lock).unwrap()).unwrap();
    assert_eq!(holder["pid"], std::process::id());
    let config = harness.config.clone();
    let tools = crate::tools::available(&config, crate::test_support::tools());
    let error = crate::server::start_with_tools(config, tools)
        .await
        .err()
        .unwrap();
    assert!(error.to_string().contains("already in use"), "{error}");
    harness.stop().await;
    assert!(!lock.exists());

    std::fs::write(
        &lock,
        json!({ "host": "login9", "pid": 31337, "startedAt": "2026-11-06T22:00:00Z" }).to_string(),
    )
    .unwrap();
    let start = || {
        let config = harness.config.clone();
        let tools = crate::tools::available(&config, crate::test_support::tools());
        crate::server::start_with_tools(config, tools)
    };
    let (first, second) = tokio::join!(start(), start());
    for result in [first, second] {
        let error = result.err().unwrap().to_string();
        assert!(error.contains("login9 (pid 31337"), "{error}");
    }
    assert!(lock.exists());
    assert!(crate::instance::unlock(&harness.data())
        .unwrap()
        .contains("login9"));
    harness.boot().await.unwrap();
    assert!(crate::instance::unlock(&harness.data())
        .unwrap_err()
        .contains("still holds"));
    harness.stop().await;
}

#[tokio::test]
async fn check_slurm_reports_every_node_check() {
    let dir = tempfile::tempdir().unwrap();
    let fake = FakeSlurm::new(&dir.path().join("slurm"));
    let mut config = crate::config::ServeConfig::simulated(dir.path().join("data"), "x");
    configure(&mut config, dir.path(), 1);
    let settings = config.slurm.clone().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    for (verdict, stderr, unpacking, setuid) in [
        ("pass", "ordinary output", false, false),
        (
            "pass",
            "INFO:    Converting SIF file to temporary sandbox...",
            true,
            false,
        ),
        ("fail", "FATAL: No space left on device", false, false),
        (
            "fail",
            "FATAL:   container creation failed: configuration disallows users from mounting SIF squashFS partition in setuid mode, try --userns",
            false,
            true,
        ),
    ] {
        let passed = verdict == "pass";
        let hook = fake.mode_path("on_submit");
        std::fs::write(
            &hook,
            format!(
                "#!/bin/bash\nout=$(sed -n 's/^#SBATCH --output=//p' \"$2\")\nprintf 'PROBE image pass\\nPROBE data-root:facility pass\\nPROBE projects pass\\nPROBE tmp pass\\nPROBE isolation {verdict}\\nPROBE gpus pass 2 visible\\n' > \"$out\"\nerr=$(sed -n 's/^#SBATCH --error=//p' \"$2\")\nprintf '%s\\n' 'private stderr' '{stderr}' > \"$err\"\n"
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        fake.mode("initial_queue", Some("none"));
        fake.mode("initial_sacct", Some("COMPLETED|0:0"));
        let report = super::probe::check(
            &settings,
            &data_dir,
            &config.data_roots,
            "gpu-2",
            Duration::from_secs(10),
            super::probe::Source::CheckSlurm,
        )
        .await
        .unwrap();
        let text = report.render();
        assert_eq!(report.passed(), passed, "{text}");
        assert_eq!(text.contains("[warn]"), unpacking, "{text}");
        assert_eq!(
            text.contains("no space left on device"),
            !passed && !setuid,
            "{text}"
        );
        assert_eq!(text.contains("\"userns\": true"), setuid, "{text}");
        if setuid {
            assert!(text.contains("squashfuse_ll"), "{text}");
            assert!(text.contains("can mount"), "{text}");
            assert!(text.contains("slurm.json"), "{text}");
            assert!(
                !text.contains("APPTAINER_USERNS=1"),
                "check-slurm hint should not suggest cryo-em restart:\n{text}"
            );
            let cryo_report = super::probe::check(
                &settings,
                &data_dir,
                &config.data_roots,
                "gpu-2",
                Duration::from_secs(10),
                super::probe::Source::CryoEm,
            )
            .await
            .unwrap();
            let cryo_text = cryo_report.render();
            assert!(cryo_text.contains("\"userns\": true"), "{cryo_text}");
            assert!(cryo_text.contains("rename "), "{cryo_text}");
            assert!(cryo_text.contains("APPTAINER_USERNS=1"), "{cryo_text}");
            let hint_line = cryo_text
                .lines()
                .find(|line| line.starts_with("hint: Setuid Apptainer"))
                .unwrap();
            let sentences = hint_line.matches(". ").count() + 1;
            assert!(
                sentences <= 3,
                "setuid hint must be at most 3 sentences ({sentences}): {hint_line}"
            );
        }
        assert!(!text.contains("private stderr"));
        for check in [
            "image",
            "data-root:facility",
            "projects",
            "tmp",
            "isolation",
            "gpus",
        ] {
            assert!(text.contains(&format!("] {check}: ")), "{text}");
        }
        assert_eq!(text.contains("probe output kept"), !passed, "{text}");
    }
    let slurm_id = fake.ids()[0].clone();
    let env = fake.kept(&slurm_id, "env");
    for name in super::probe::BIND_VARIABLES {
        assert!(
            env.contains(&format!(
                "{name}={}",
                data_dir.join("slurm-checks").display()
            )),
            "{env}"
        );
    }
    let script = fake.kept(&slurm_id, "script");
    assert!(script.contains("env -i"));
    assert!(!script.contains(" --userns "));
    assert!(script.contains(" --nv "));
    assert!(script.contains("#SBATCH --gres=gpu:2"));
    assert!(script.contains("check isolation"));
    assert!(script.contains("/token"));
    let mut userns_settings = settings.clone();
    userns_settings.config.userns = true;
    let hook = fake.mode_path("on_submit");
    std::fs::write(
        &hook,
        "#!/bin/bash\nout=$(sed -n 's/^#SBATCH --output=//p' \"$2\")\nprintf 'PROBE image pass\\nPROBE data-root:facility pass\\nPROBE projects pass\\nPROBE tmp pass\\nPROBE isolation pass\\nPROBE gpus pass 2 visible\\n' > \"$out\"\n",
    )
    .unwrap();
    let userns_report = super::probe::check(
        &userns_settings,
        &data_dir,
        &config.data_roots,
        "gpu-2",
        Duration::from_secs(10),
        super::probe::Source::CheckSlurm,
    )
    .await
    .unwrap();
    assert!(userns_report.passed());
    let userns_id = fake.ids().last().unwrap().clone();
    assert!(fake.kept(&userns_id, "script").contains(" --userns --nv "));
    let error = super::probe::check(
        &settings,
        &data_dir,
        &[],
        "nope",
        Duration::from_secs(1),
        super::probe::Source::CheckSlurm,
    )
    .await
    .unwrap_err();
    assert!(error.contains("unknown profile"));

    fake.mode("sbatch", Some("reject"));
    let refused = super::probe::check(
        &settings,
        &data_dir,
        &[],
        "gpu-2",
        Duration::from_secs(5),
        super::probe::Source::CheckSlurm,
    )
    .await
    .unwrap_err();
    assert!(
        refused.contains("sbatch refused the probe")
            && refused.contains("Invalid partition name specified")
            && refused.contains("slurm.json")
            && refused.contains("edit ")
            && !refused.contains("delete"),
        "unexpected refusal message: {refused}"
    );

    fake.mode("sbatch", Some("lose_header"));
    let unknown = super::probe::check(
        &settings,
        &data_dir,
        &[],
        "gpu-2",
        Duration::from_secs(5),
        super::probe::Source::CheckSlurm,
    )
    .await
    .unwrap_err();
    assert!(
        unknown.contains("unclear whether Slurm accepted the probe")
            && unknown.contains("Header lengths are longer than data received")
            && !unknown.contains("refused"),
        "unexpected unknown-submit message: {unknown}"
    );
}

#[tokio::test]
async fn probe_stops_unpacking_on_low_space_and_keeps_other_modes_unchanged() {
    use std::os::unix::fs::PermissionsExt;

    // Floor formula: max(image / 4, 1 GiB) in KiB.
    assert_eq!(super::probe::unpack_floor_kib(1024 * 1024), 1024 * 1024);
    assert_eq!(
        super::probe::unpack_floor_kib(8 * 1024 * 1024 * 1024),
        2 * 1024 * 1024
    );

    let dir = tempfile::tempdir().unwrap();
    let fake = FakeSlurm::new(&dir.path().join("slurm"));
    let mut config = crate::config::ServeConfig::simulated(dir.path().join("data"), "x");
    configure(&mut config, dir.path(), 1);
    let mut settings = config.slurm.clone().unwrap();
    // 8 GiB sparse stand-in image => 4x = 32 GiB (34.4 GB), floor = 2 GiB (2,097,152 KiB).
    let image = dir.path().join("relion.sif");
    let image_file = std::fs::File::create(&image).unwrap();
    image_file.set_len(8 * 1024 * 1024 * 1024).unwrap();
    drop(image_file);
    settings.config.image = image;

    let state_dir = dir.path().join("fake-state");
    let scratch_dir = dir.path().join("node-scratch");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&scratch_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();

    // Stand-in Apptainer controlled by state_dir/mode + stand-in df controlled by state_dir/df_seq.
    // Paths are baked into the scripts because `env -i` clears non-allowlisted variables before apptainer.
    let standin_bin = dir.path().join("standin-bin");
    std::fs::create_dir_all(&standin_bin).unwrap();
    let fake_apptainer = standin_bin.join("apptainer");
    std::fs::write(
        &fake_apptainer,
        format!(
            r#"#!/bin/bash
set -euo pipefail
mode=$(cat "{state}/mode")
if [ "$mode" = "unpack-falls" ] || [ "$mode" = "unpack-mid" ] || [ "$mode" = "unpack-bad-df" ]; then
  printf 'INFO:    Converting SIF file to temporary sandbox...\n' >&2
  mkdir -p "$APPTAINER_TMPDIR/sandbox/ro"
  printf 'x' > "$APPTAINER_TMPDIR/sandbox/ro/file"
  chmod 555 "$APPTAINER_TMPDIR/sandbox/ro"
fi
if [ "$mode" = "unpack-falls" ]; then
  (sleep 60) &
  wait
  exit 0
fi
if [ "$mode" = "helper-keeps-stderr" ]; then
  # Background helper inherits stderr and stays alive after apptainer exits.
  (echo "$BASHPID" > "{state}/helper.pid"; sleep 60) &
  printf 'PROBE image pass\nPROBE data-root:facility pass\nPROBE projects pass\nPROBE tmp pass\nPROBE isolation pass\n'
  exit 0
fi
if [ "$mode" = "unpack-mid" ]; then
  # Stay alive long enough for at least one poll tick to check df.
  sleep 1.2
fi
printf 'PROBE image pass\nPROBE data-root:facility pass\nPROBE projects pass\nPROBE tmp pass\nPROBE isolation pass\n'
"#,
            state = state_dir.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_apptainer, std::fs::Permissions::from_mode(0o755)).unwrap();
    settings.config.apptainer = fake_apptainer;

    // Stand-in df pops one line per call from df_seq (repeating the last line once exhausted).
    let fake_df = standin_bin.join("df");
    std::fs::write(
        &fake_df,
        format!(
            r#"#!/bin/bash
idx_file="{state}/df_idx"
seq_file="{state}/df_seq"
idx=$(cat "$idx_file" 2>/dev/null || echo 0)
idx=$((idx + 1))
printf '%s\n' "$idx" > "$idx_file"
val=$(sed -n "${{idx}}p" "$seq_file")
if [ -z "$val" ]; then
  val=$(tail -n 1 "$seq_file")
fi
if [ "$val" = "invalid" ]; then
  echo "df: unavailable" >&2
  exit 1
fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/sda1 100000000 0 %s 50%% /tmp\n' "$val"
"#,
            state = state_dir.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_df, std::fs::Permissions::from_mode(0o755)).unwrap();

    let hook = fake.mode_path("on_submit");
    std::fs::write(
        &hook,
        format!(
            r#"#!/bin/bash
out=$(sed -n 's/^#SBATCH --output=//p' "$2")
err=$(sed -n 's/^#SBATCH --error=//p' "$2")
PATH="{bin}:$PATH" TMPDIR="{scratch}" bash "$2" >"$out" 2>"$err"
code=$?
if [ "$code" -eq 0 ]; then
  printf 'COMPLETED|0:0\n' > "{slurm_dir}/state/jobs/$1/sacct"
else
  printf 'FAILED|%s:0\n' "$code" > "{slurm_dir}/state/jobs/$1/sacct"
fi
"#,
            bin = standin_bin.display(),
            scratch = scratch_dir.display(),
            slurm_dir = dir.path().join("slurm").display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    fake.mode("initial_queue", Some("none"));

    // 1. Free space starts above the 2 GiB floor (3,000,000 KiB) and falls below (1,500,000 KiB)
    //    during unpacking: stopped promptly, scratch cleaned (including read-only dir), hint shown.
    std::fs::write(state_dir.join("mode"), "unpack-falls").unwrap();
    std::fs::write(state_dir.join("df_idx"), "0").unwrap();
    std::fs::write(state_dir.join("df_seq"), "3000000\n1500000\n").unwrap();
    let started = std::time::Instant::now();
    let low = super::probe::check(
        &settings,
        &data_dir,
        &config.data_roots,
        "cpu",
        Duration::from_secs(15),
        super::probe::Source::CryoEm,
    )
    .await
    .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(8),
        "probe should stop promptly when space falls below the floor: {:?}",
        started.elapsed()
    );
    let low_text = low.render();
    assert!(!low.passed(), "{low_text}");
    assert!(
        std::fs::read_dir(&scratch_dir).unwrap().next().is_none(),
        "scratch dir should be cleaned after stopping low-space unpack"
    );
    assert!(low_text.contains("only 1.5 GB was left"), "{low_text}");
    assert!(low_text.contains("34.4 GB"), "{low_text}");
    assert!(low_text.contains("4x the image size"), "{low_text}");
    assert!(
        low_text.contains(&scratch_dir.display().to_string()),
        "{low_text}"
    );
    assert!(low_text.contains("squashfuse_ll"), "{low_text}");
    assert!(low_text.contains("can mount"), "{low_text}");
    assert!(low_text.contains("\"scratch\""), "{low_text}");
    assert!(low_text.contains("TMPDIR"), "{low_text}");
    assert!(
        !low_text.contains("[warn]"),
        "low-space hint replaces generic warn:\n{low_text}"
    );
    // Confirm df was actually polled at least twice (started above floor, fell below).
    let df_calls: u32 = std::fs::read_to_string(state_dir.join("df_idx"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(
        df_calls >= 2,
        "expected >= 2 df checks as space fell, got {df_calls}"
    );

    // 2. Free space below 4x (10,000,000 KiB ≈ 10.2 GB < 34.4 GB) but always above the 2 GiB floor:
    //    passes with the existing [warn].
    std::fs::write(state_dir.join("mode"), "unpack-mid").unwrap();
    std::fs::write(state_dir.join("df_idx"), "0").unwrap();
    std::fs::write(state_dir.join("df_seq"), "10000000\n").unwrap();
    let mid = super::probe::check(
        &settings,
        &data_dir,
        &config.data_roots,
        "cpu",
        Duration::from_secs(15),
        super::probe::Source::CryoEm,
    )
    .await
    .unwrap();
    let mid_text = mid.render();
    assert!(mid.passed(), "{mid_text}");
    assert!(mid_text.contains("[warn]"), "{mid_text}");
    assert!(!mid_text.contains("Stopped the probe"), "{mid_text}");
    assert!(std::fs::read_dir(&scratch_dir).unwrap().next().is_none());

    // 3. Direct mount with almost no free space (16 KiB, no unpack marker): passes, no [warn].
    std::fs::write(state_dir.join("mode"), "direct").unwrap();
    std::fs::write(state_dir.join("df_idx"), "0").unwrap();
    std::fs::write(state_dir.join("df_seq"), "16\n").unwrap();
    let direct = super::probe::check(
        &settings,
        &data_dir,
        &config.data_roots,
        "cpu",
        Duration::from_secs(15),
        super::probe::Source::CryoEm,
    )
    .await
    .unwrap();
    let direct_text = direct.render();
    assert!(direct.passed(), "{direct_text}");
    assert!(!direct_text.contains("[warn]"), "{direct_text}");
    assert!(!direct_text.contains("Stopped the probe"), "{direct_text}");
    assert!(std::fs::read_dir(&scratch_dir).unwrap().next().is_none());

    // 4. Unusable df output during unpack: watcher does nothing, probe passes with [warn].
    std::fs::write(state_dir.join("mode"), "unpack-bad-df").unwrap();
    std::fs::write(state_dir.join("df_idx"), "0").unwrap();
    std::fs::write(state_dir.join("df_seq"), "invalid\n").unwrap();
    let bad_df = super::probe::check(
        &settings,
        &data_dir,
        &config.data_roots,
        "cpu",
        Duration::from_secs(15),
        super::probe::Source::CryoEm,
    )
    .await
    .unwrap();
    let bad_df_text = bad_df.render();
    assert!(bad_df.passed(), "{bad_df_text}");
    assert!(bad_df_text.contains("[warn]"), "{bad_df_text}");

    // 5. Helper keeps stderr open after Apptainer exits: probe returns promptly and helper is gone.
    std::fs::write(state_dir.join("mode"), "helper-keeps-stderr").unwrap();
    std::fs::write(state_dir.join("df_idx"), "0").unwrap();
    std::fs::write(state_dir.join("df_seq"), "10000000\n").unwrap();
    let started = std::time::Instant::now();
    let helper = super::probe::check(
        &settings,
        &data_dir,
        &config.data_roots,
        "cpu",
        Duration::from_secs(15),
        super::probe::Source::CryoEm,
    )
    .await
    .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "probe should not wait for helper holding stderr: {:?}",
        started.elapsed()
    );
    assert!(helper.passed(), "{}", helper.render());
    let helper_pid: i32 = std::fs::read_to_string(state_dir.join("helper.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(helper_pid > 1);
    let alive = std::process::Command::new("kill")
        .args(["-0", &helper_pid.to_string()])
        .status()
        .unwrap()
        .success();
    assert!(
        !alive,
        "helper process {helper_pid} should be stopped after probe exits"
    );
}

#[test]
fn probe_script_stop_group_signals_exit_code_and_multistep() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let scratch_dir = dir.path().join("scratch");
    let project_dir = dir.path().join("project");
    let job_dir = dir.path().join("job");
    let standin_bin = dir.path().join("bin");
    for path in [
        &state_dir,
        &scratch_dir,
        &project_dir,
        &job_dir,
        &standin_bin,
    ] {
        std::fs::create_dir_all(path).unwrap();
    }
    let image = dir.path().join("relion.sif");
    std::fs::write(&image, b"sif").unwrap();

    let fake_apptainer = standin_bin.join("apptainer");
    std::fs::write(
        &fake_apptainer,
        format!(
            r#"#!/bin/bash
set -euo pipefail
mode=$(cat "{state}/mode")
# Last argument is our step tag (from Step::argv).
tag="${{@: -1}}"
case "$mode" in
  ignore-term)
    printf 'INFO:    Converting SIF file to temporary sandbox...\n' >&2
    mkdir -p "$APPTAINER_TMPDIR/sandbox/ro"
    printf 'x' > "$APPTAINER_TMPDIR/sandbox/ro/file"
    chmod 555 "$APPTAINER_TMPDIR/sandbox/ro"
    # Descendant ignores TERM, closes stderr/stdout, and writes to scratch repeatedly.
    (
      trap '' TERM
      exec >/dev/null 2>&1
      echo "$BASHPID" > "{state}/desc.pid"
      for ((i=0; i<300; i++)); do
        printf 'x\n' >> "$APPTAINER_TMPDIR/leaked" 2>/dev/null || true
        sleep 0.05
      done
    ) &
    wait
    ;;
  term-shell)
    echo "$$" > "{state}/app.pid"
    mkdir -p "$APPTAINER_TMPDIR/sandbox"
    printf 'x' > "$APPTAINER_TMPDIR/sandbox/file"
    (sleep 60) &
    wait
    ;;
  exit-42)
    exit 42
    ;;
  multistep)
    if [ "$tag" = "step1" ]; then
      printf 'INFO:    Converting SIF file to temporary sandbox...\n' >&2
      printf '100\n' > "{state}/df_kib"
      exit 0
    fi
    # step2 mounts directly while df is below floor; must not react to step1's unpack line.
    sleep 1.3
    printf 'step2-ok\n'
    exit 0
    ;;
esac
"#,
            state = state_dir.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_apptainer, std::fs::Permissions::from_mode(0o755)).unwrap();

    let fake_df = standin_bin.join("df");
    std::fs::write(
        &fake_df,
        format!(
            r#"#!/bin/bash
val=$(cat "{state}/df_kib")
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/sda1 100000000 0 %s 50%% /tmp\n' "$val"
"#,
            state = state_dir.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_df, std::fs::Permissions::from_mode(0o755)).unwrap();

    let profile = crate::profiles::Profile {
        name: "cpu".into(),
        partition: None,
        account: None,
        qos: None,
        cpus: 2,
        gpus: 0,
        memory: Some("4G".into()),
        time: Some("00:10:00".into()),
        gres: None,
    };
    let scratch_cfg = super::config::Scratch::Variable("TMPDIR".into());
    let path_env = format!(
        "{}:{}",
        standin_bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );

    let render_steps = |steps: &[super::script::Step]| {
        super::script::render_probe(
            &super::script::Script {
                name: "nd-probe-test",
                job_dir: &job_dir,
                project_dir: &project_dir,
                roots: &[],
                profile: &profile,
                userns: false,
                gpu: false,
                apptainer: &fake_apptainer,
                image: &image,
                scratch: &scratch_cfg,
                steps,
            },
            Some(1024 * 1024),
        )
    };

    // Real-job render stays free of probe watcher helpers.
    let single_step = [super::script::Step {
        argv: vec!["step1".into()],
        ranks: None,
    }];
    let real_script = super::script::render(&super::script::Script {
        name: "nd-real",
        job_dir: &job_dir,
        project_dir: &project_dir,
        roots: &[],
        profile: &profile,
        userns: false,
        gpu: false,
        apptainer: &fake_apptainer,
        image: &image,
        scratch: &scratch_cfg,
        steps: &single_step,
    });
    assert!(!real_script.contains("stop_group"));
    assert!(!real_script.contains("NEURODESK_PROBE_LOW_SPACE"));
    assert!(!real_script.contains("err_log"));

    let script_path = job_dir.join("job.sbatch");
    std::fs::write(&script_path, render_steps(&single_step)).unwrap();

    let run_isolated = |script_file: &Path| {
        let out = std::fs::File::create(job_dir.join("run.out")).unwrap();
        let err = std::fs::File::create(job_dir.join("run.err")).unwrap();
        let mut cmd = Command::new("bash");
        cmd.arg(script_file)
            .env("PATH", &path_env)
            .env("TMPDIR", &scratch_dir)
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err))
            .process_group(0);
        cmd.spawn().unwrap()
    };

    // 1. Descendant ignores TERM and has closed stderr: killed via SIGKILL before scratch is cleaned.
    std::fs::write(state_dir.join("mode"), "ignore-term").unwrap();
    std::fs::write(state_dir.join("df_kib"), "100").unwrap();
    let mut child = run_isolated(&script_path);
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(1));
    let desc_pid: i32 = std::fs::read_to_string(state_dir.join("desc.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(desc_pid > 1);
    let desc_alive = Command::new("kill")
        .args(["-0", &desc_pid.to_string()])
        .status()
        .unwrap()
        .success();
    assert!(
        !desc_alive,
        "TERM-ignoring descendant {desc_pid} must be dead before probe exits"
    );
    std::thread::sleep(Duration::from_millis(150));
    assert!(
        std::fs::read_dir(&scratch_dir).unwrap().next().is_none(),
        "scratch must stay clean after descendant is killed"
    );
    let err_text = std::fs::read_to_string(job_dir.join("run.err")).unwrap();
    assert!(err_text.contains("NEURODESK_PROBE_LOW_SPACE"), "{err_text}");

    // 2. TERM to the batch shell only: container group gone, scratch cleaned, non-zero exit.
    std::fs::write(state_dir.join("mode"), "term-shell").unwrap();
    std::fs::write(state_dir.join("df_kib"), "5000000").unwrap();
    let app_pid_file = state_dir.join("app.pid");
    let _ = std::fs::remove_file(&app_pid_file);
    let mut shell = run_isolated(&script_path);
    let shell_pid = shell.id();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let app_pid: i32 = loop {
        if let Ok(text) = std::fs::read_to_string(&app_pid_file) {
            if let Ok(pid) = text.trim().parse::<i32>() {
                if pid > 1 {
                    break pid;
                }
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "stand-in apptainer did not record its PID"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    // Signal ONLY the batch shell PID (not a process group).
    assert!(Command::new("kill")
        .args(["-TERM", &shell_pid.to_string()])
        .status()
        .unwrap()
        .success());
    let term_status = shell.wait().unwrap();
    assert!(
        !term_status.success(),
        "TERM to batch shell must exit non-zero: {term_status:?}"
    );
    let group_alive = Command::new("kill")
        .args(["-0", "--", &format!("-{app_pid}")])
        .status()
        .unwrap()
        .success();
    assert!(
        !group_alive,
        "container process group -{app_pid} must be gone after TERM to batch shell"
    );
    assert!(
        std::fs::read_dir(&scratch_dir).unwrap().next().is_none(),
        "scratch must be cleaned after TERM to batch shell"
    );

    // 3. Container exit code is preserved.
    std::fs::write(state_dir.join("mode"), "exit-42").unwrap();
    let status42 = run_isolated(&script_path).wait().unwrap();
    assert_eq!(status42.code(), Some(42));
    assert!(std::fs::read_dir(&scratch_dir).unwrap().next().is_none());

    // 4. Multiple `run` calls: step 2 does not react to step 1's unpack marker.
    let two_steps = [
        super::script::Step {
            argv: vec!["step1".into()],
            ranks: None,
        },
        super::script::Step {
            argv: vec!["step2".into()],
            ranks: None,
        },
    ];
    let multi_path = job_dir.join("multi.sbatch");
    std::fs::write(&multi_path, render_steps(&two_steps)).unwrap();
    std::fs::write(state_dir.join("mode"), "multistep").unwrap();
    std::fs::write(state_dir.join("df_kib"), "5000000").unwrap();
    let multi_status = run_isolated(&multi_path).wait().unwrap();
    assert!(
        multi_status.success(),
        "step 2 should not be stopped by step 1's unpack line: stderr={}",
        std::fs::read_to_string(job_dir.join("run.err")).unwrap_or_default()
    );
    assert!(std::fs::read_to_string(job_dir.join("run.out"))
        .unwrap()
        .contains("step2-ok"));
    assert!(!std::fs::read_to_string(job_dir.join("run.err"))
        .unwrap()
        .contains("NEURODESK_PROBE_LOW_SPACE"));
}
