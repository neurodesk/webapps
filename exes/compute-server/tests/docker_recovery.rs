//! Focused regression tests for Docker container cleanup, fail-closed recovery
//! (#1332), late-created container cleanup across restarts, and status 137 hints.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use compute_server::api::new_job_id;
use compute_server::jobs::{
    DeleteError, JobStore, Status, StoreOptions, SubmissionIdentity, SubmitError,
};
use compute_server::profiles::Profiles;
use compute_server::runner::docker::{container_name, DockerRunner};
use compute_server::tools::{self, JobInputs, ValidatedJob};

/// Fake `docker` backed by files in `$STATE_DIR`:
/// - `containers/<name>`: existing containers
/// - `calls.log`: every non-run docker invocation (`container ls ...`, `rm ...`)
/// - `runs.log`: every `docker run` container name
/// - `mode` (or per-job mode file):
///   - `disconnect`: creates container, leaves it behind, creates `down`, exits 125
///   - `pull-hang`: prints `pulling`, sleeps without creating container (simulates delayed create)
///   - `kill-137`: exits 137 without leaving a container
///   - `ok` (default): writes `/job/out/volume.nii.gz` and exits 0
const FAKE_DOCKER: &str = r#"#!/bin/sh
set -eu
state_dir="$(dirname "$0")"
containers="$state_dir/containers"
mkdir -p "$containers"

case "${1:-}" in
  container)
    printf '%s\n' "$*" >> "$state_dir/calls.log"
    [ ! -e "$state_dir/down" ] || exit 1
    filter="${5:-}"
    name="${filter#name=^}"
    name="${name%\$}"
    [ "${6:-} ${7:-}" = "--format {{.Names}}" ] || exit 1
    if [ -e "$containers/$name" ]; then
      printf '%s\n' "$name"
    fi
    exit 0
    ;;
  rm)
    printf '%s\n' "$*" >> "$state_dir/calls.log"
    [ ! -e "$state_dir/down" ] || exit 1
    rm -f "$containers/${4:-}"
    exit 0
    ;;
  run)
    name=""
    job_dir=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--name" ]; then
        name="$arg"
      fi
      case "$arg" in
        *:/job) job_dir="${arg%:/job}" ;;
      esac
      prev="$arg"
    done
    printf '%s\n' "$name" >> "$state_dir/runs.log"
    mode="ok"
    if [ -f "$state_dir/mode" ]; then
      mode="$(cat "$state_dir/mode")"
    fi
    case "$mode" in
      disconnect)
        : > "$containers/$name"
        : > "$state_dir/down"
        echo 'docker: Error response from daemon: connection lost' >&2
        exit 125
        ;;
      pull-hang)
        echo 'pulling image before delayed containers/create' >&2
        exec sleep 60
        ;;
      kill-137)
        echo '2026-01-01 10:00:00 [INFO] NeSVoR training starts.' >&2
        exit 137
        ;;
      *)
        echo volume > "$job_dir/out/volume.nii.gz"
        exit 0
        ;;
    esac
    ;;
  *)
    exit 1
    ;;
esac
"#;

fn install_fake_docker(dir: &Path) -> String {
    let tmp = dir.join("docker.tmp");
    let bin = dir.join("docker");
    std::fs::write(&tmp, FAKE_DOCKER).unwrap();
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::rename(&tmp, &bin).unwrap();
    bin.display().to_string()
}

fn nesvor_job() -> ValidatedJob {
    ValidatedJob {
        tool: "nesvor".into(),
        command: "reconstruct".into(),
        inputs: JobInputs::Nesvor { stacks: Vec::new() },
        options: serde_json::Map::new(),
        warnings: Vec::new(),
    }
}

fn store_options(data_dir: &Path) -> StoreOptions {
    StoreOptions {
        simulated: false,
        cpu: true,
        gpu: Arc::default(),
        retain: Duration::ZERO,
        parallel: 1,
        data_dir: data_dir.to_path_buf(),
        max_download_bytes: 1024 * 1024,
        profiles: Profiles::local(),
    }
}

fn submit_job(
    store: &JobStore,
    data_dir: &Path,
    id: &str,
    key: &str,
) -> Result<usize, SubmitError> {
    let job_dir = data_dir.join("jobs").join(id);
    std::fs::create_dir_all(job_dir.join("in")).unwrap();
    std::fs::create_dir_all(job_dir.join("out")).unwrap();
    let tool = tools::registry()[0].clone();
    store.submit(
        SubmissionIdentity {
            owner: "owner".into(),
            key: key.into(),
            fingerprint: format!("fp-{key}"),
        },
        id.to_string(),
        tool,
        nesvor_job(),
        job_dir,
    )
}

fn build_store(data_dir: &Path, docker_bin: &str, removal_limit: Duration) -> Arc<JobStore> {
    let runner = DockerRunner::new("test-image".into(), data_dir.to_path_buf())
        .with_program(docker_bin)
        .with_removal_limit(removal_limit);
    JobStore::new(Arc::new(runner), tools::registry(), store_options(data_dir))
}

fn read_lines(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

fn container_path(fake_dir: &Path, job_id: &str) -> PathBuf {
    fake_dir.join("containers").join(container_name(job_id))
}

#[tokio::test]
async fn attached_docker_run_disconnect_with_daemon_down_fails_closed_until_restart_confirms_removal(
) {
    let data = tempfile::tempdir().unwrap();
    let fake = tempfile::tempdir().unwrap();
    let docker_bin = install_fake_docker(fake.path());
    std::fs::write(fake.path().join("mode"), "disconnect").unwrap();

    let store = build_store(data.path(), &docker_bin, Duration::from_millis(300));
    store.recover().unwrap();

    let job1 = new_job_id();
    let job2 = new_job_id();
    let job3 = new_job_id();
    submit_job(&store, data.path(), &job1, "k1").unwrap();
    // Queue a second job behind job1 before starting the dispatcher (--parallel 1).
    submit_job(&store, data.path(), &job2, "k2").unwrap();
    store.start(Duration::from_secs(60));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if store.view(&job1).and_then(|view| view.error).is_some() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "job1 never recorded termination-unconfirmed"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Job1 stays nonterminal (Running, not Cancelled) with termination-unconfirmed.
    let view1 = store.view(&job1).unwrap();
    assert_eq!(view1.status, Status::Running);
    assert!(view1.finished_at.is_none());
    assert_eq!(view1.error.unwrap().code, "termination-unconfirmed");

    // Old container is still alive on Docker, and job2 NEVER ran alongside it.
    assert!(container_path(fake.path(), &job1).exists());
    assert_eq!(
        read_lines(&fake.path().join("runs.log")),
        vec![container_name(&job1)]
    );
    assert_eq!(store.view(&job2).unwrap().status, Status::Queued);

    // New admissions fail closed, and job1's files are protected.
    assert!(store.runner_health().is_err());
    assert!(matches!(
        submit_job(&store, data.path(), &job3, "k3"),
        Err(SubmitError::Unavailable(_))
    ));
    assert!(matches!(
        store.delete(&job1).await,
        Err(DeleteError::Conflict(_))
    ));
    store.sweep().await;
    assert!(data
        .path()
        .join("jobs")
        .join(&job1)
        .join("job.json")
        .exists());

    // Stop the server while daemon is still down; shutdown must not hang or mark user-cancelled.
    tokio::time::timeout(Duration::from_secs(3), store.shutdown())
        .await
        .expect("shutdown timed out");

    // Restart while Docker daemon is STILL down must refuse to allow jobs.
    let blocked = build_store(data.path(), &docker_bin, Duration::from_millis(300));
    assert!(
        blocked.recover().is_err(),
        "startup must refuse when exact container cannot be confirmed gone"
    );
    assert!(container_path(fake.path(), &job1).exists());

    // Daemon recovers: restart must remove exact container and mark job1 interrupted.
    std::fs::remove_file(fake.path().join("down")).unwrap();
    std::fs::write(fake.path().join("mode"), "ok").unwrap();
    let restarted = build_store(data.path(), &docker_bin, Duration::from_secs(5));
    restarted.recover().unwrap();
    assert!(
        !container_path(fake.path(), &job1).exists(),
        "restart must remove leftover container before allowing jobs"
    );
    let recovered = restarted.view(&job1).unwrap();
    assert_eq!(recovered.status, Status::Failed);
    assert_eq!(recovered.error.unwrap().code, "interrupted");
    assert!(restarted.runner_health().is_ok());

    // A new job now runs cleanly after recovery.
    restarted.start(Duration::from_secs(60));
    let job4 = new_job_id();
    submit_job(&restarted, data.path(), &job4, "k4").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if restarted.view(&job4).unwrap().status == Status::Succeeded {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "job4 did not succeed"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    restarted.shutdown().await;
}

#[tokio::test]
async fn delayed_create_after_not_found_cancel_is_cleaned_up_on_restart_without_touching_other_servers_or_historical_jobs(
) {
    let data = tempfile::tempdir().unwrap();
    let fake = tempfile::tempdir().unwrap();
    let docker_bin = install_fake_docker(fake.path());

    // Simulate another compute server sharing the same Docker daemon.
    let other_server_job = new_job_id();
    std::fs::create_dir_all(fake.path().join("containers")).unwrap();
    let other_container = container_path(fake.path(), &other_server_job);
    std::fs::write(&other_container, b"").unwrap();

    // Run 3 normal historical jobs first so <data-dir>/jobs contains terminal history.
    std::fs::write(fake.path().join("mode"), "ok").unwrap();
    let store = build_store(data.path(), &docker_bin, Duration::from_secs(5));
    store.recover().unwrap();
    store.start(Duration::from_secs(60));
    let mut historical = Vec::new();
    for idx in 0..3 {
        let id = new_job_id();
        submit_job(&store, data.path(), &id, &format!("hist-{idx}")).unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if store.view(&id).unwrap().status == Status::Succeeded {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        historical.push(id);
    }

    // Now simulate a delayed second containers/create after image pull, cancelled before creation.
    std::fs::write(fake.path().join("mode"), "pull-hang").unwrap();
    let cancelled_id = new_job_id();
    submit_job(&store, data.path(), &cancelled_id, "late-cancel").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if store
            .view(&cancelled_id)
            .and_then(|view| view.message)
            .is_some_and(|msg| msg.contains("pulling"))
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    store.cancel(&cancelled_id).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if store.view(&cancelled_id).unwrap().status == Status::Cancelled {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Stop server BEFORE the 1s retry fires; also delete the terminal job record to prove
    // cleanup does not depend on retaining historical job directories.
    store.delete(&cancelled_id).await.unwrap();
    store.shutdown().await;
    assert!(data.path().join("docker-late-cleanup.json").exists());

    // Release the delayed containers/create while the server is stopped: zero-byte Created container.
    let late_container = container_path(fake.path(), &cancelled_id);
    std::fs::write(&late_container, b"").unwrap();
    let _ = std::fs::remove_file(fake.path().join("calls.log"));

    // Restart on the same locked data dir: exact late container is removed, nothing else touched.
    let restarted = build_store(data.path(), &docker_bin, Duration::from_secs(5));
    restarted.recover().unwrap();
    assert!(
        !late_container.exists(),
        "delayed Created container must be removed on restart"
    );
    assert!(
        other_container.exists(),
        "another server's container on the shared Docker daemon must not be touched"
    );
    assert!(
        !data.path().join("docker-late-cleanup.json").exists(),
        "pending cleanup state should be cleared once confirmed removed"
    );

    // Verify Docker was ONLY queried for the exact cancelled container name (no historical jobs, no prefix sweep).
    let calls = read_lines(&fake.path().join("calls.log"));
    let expected_name = container_name(&cancelled_id);
    assert!(!calls.is_empty(), "expected scoped Docker cleanup calls");
    for call in &calls {
        assert!(
            call.contains(&expected_name),
            "unexpected Docker call outside exact pending name: {call}"
        );
        for old in &historical {
            assert!(
                !call.contains(old),
                "historical job {old} should not trigger Docker calls: {call}"
            );
        }
        assert!(
            !call.contains(&other_server_job),
            "other server job should never be queried: {call}"
        );
    }

    // Second restart must make ZERO Docker calls.
    let _ = std::fs::remove_file(fake.path().join("calls.log"));
    let third = build_store(data.path(), &docker_bin, Duration::from_secs(5));
    third.recover().unwrap();
    assert!(
        read_lines(&fake.path().join("calls.log")).is_empty(),
        "subsequent restarts must make zero Docker calls"
    );
}

#[tokio::test]
async fn shutdown_during_removal_keeps_disconnect_distinct_from_explicit_cancel() {
    for (reconnect, explicit) in [(false, false), (true, false), (true, true)] {
        stop_during_removal(reconnect, explicit).await;
    }
}

async fn stop_during_removal(reconnect: bool, explicit: bool) {
    let data = tempfile::tempdir().unwrap();
    let fake = tempfile::tempdir().unwrap();
    let docker = install_fake_docker(fake.path());
    std::fs::write(fake.path().join("mode"), "disconnect").unwrap();
    let store = build_store(data.path(), &docker, Duration::from_secs(1));
    store.start(Duration::from_secs(60));
    let id = new_job_id();
    submit_job(&store, data.path(), &id, "disconnect").unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !fake.path().join("calls.log").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(store.view(&id).unwrap().error.is_none());
    if reconnect {
        if explicit {
            // The CLI has already exited. Cancellation must still account for a
            // create that Docker has not listed by the time it reconnects.
            std::fs::remove_file(container_path(fake.path(), &id)).unwrap();
            store.cancel(&id).unwrap();
        }
        let restore = async {
            while store.view(&id).unwrap().status != Status::Cancelling {
                tokio::task::yield_now().await;
            }
            std::fs::remove_file(fake.path().join("down")).unwrap();
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(store.shutdown(), restore);
        })
        .await
        .unwrap();
        let job = store.view(&id).unwrap();
        if explicit {
            assert_eq!(job.status, Status::Cancelled);
            assert!(data.path().join("docker-late-cleanup.json").exists());
        } else {
            assert_eq!(job.status, Status::Failed);
            assert_eq!(job.error.unwrap().code, "tool-failed");
        }
        return;
    }
    store.shutdown().await;
    assert_eq!(
        store.view(&id).unwrap().error.unwrap().code,
        "termination-unconfirmed"
    );
    std::fs::remove_file(fake.path().join("down")).unwrap();
    let restarted = build_store(data.path(), &docker, Duration::from_secs(5));
    restarted.recover().unwrap();
    assert_eq!(
        restarted.view(&id).unwrap().error.unwrap().code,
        "interrupted"
    );
    assert!(!container_path(fake.path(), &id).exists());
}

#[tokio::test]
async fn late_container_arriving_after_fast_restart_is_cleaned_up_by_background_watch() {
    for unavailable in [false, true] {
        late_after_restart(unavailable).await;
    }
}

async fn late_after_restart(unavailable: bool) {
    let data = tempfile::tempdir().unwrap();
    let fake = tempfile::tempdir().unwrap();
    let docker_bin = install_fake_docker(fake.path());
    std::fs::write(fake.path().join("mode"), "pull-hang").unwrap();

    let store = build_store(data.path(), &docker_bin, Duration::from_millis(300));
    store.recover().unwrap();
    store.start(Duration::from_secs(60));
    let cancelled_id = new_job_id();
    submit_job(&store, data.path(), &cancelled_id, "fast-restart").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if store
            .view(&cancelled_id)
            .and_then(|view| view.message)
            .is_some_and(|msg| msg.contains("pulling"))
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    if unavailable {
        std::fs::write(fake.path().join("down"), "").unwrap();
    }
    store.cancel(&cancelled_id).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let job = store.view(&cancelled_id).unwrap();
        if job.status == Status::Cancelled || job.error.is_some() {
            if unavailable {
                assert_eq!(job.error.unwrap().code, "termination-unconfirmed");
                assert!(data.path().join("docker-late-cleanup.json").exists());
            }
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    store.shutdown().await;

    if unavailable {
        std::fs::remove_file(fake.path().join("down")).unwrap();
    }
    // Restart BEFORE the delayed container appears in Docker.
    let restarted = build_store(data.path(), &docker_bin, Duration::from_secs(5));
    restarted.recover().unwrap();
    assert_eq!(
        restarted.view(&cancelled_id).unwrap().status,
        Status::Cancelled
    );
    restarted.start(Duration::from_secs(60));

    // Container arrives shortly AFTER restart; background watch must clean it up and clear state.
    let late_container = container_path(fake.path(), &cancelled_id);
    tokio::time::sleep(Duration::from_millis(80)).await;
    std::fs::write(&late_container, b"").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if !late_container.exists() && !data.path().join("docker-late-cleanup.json").exists() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "late container or cleanup state lingered after fast restart"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    restarted.shutdown().await;
}

#[tokio::test]
async fn docker_status_137_includes_memory_hint_without_assuming_oom_and_keeps_server_healthy() {
    let data = tempfile::tempdir().unwrap();
    let fake = tempfile::tempdir().unwrap();
    let docker_bin = install_fake_docker(fake.path());
    std::fs::write(fake.path().join("mode"), "kill-137").unwrap();

    let store = build_store(data.path(), &docker_bin, Duration::from_secs(5));
    store.recover().unwrap();
    store.start(Duration::from_secs(60));

    let killed_id = new_job_id();
    submit_job(&store, data.path(), &killed_id, "k137").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if store.view(&killed_id).unwrap().finished_at.is_some() {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let view = store.view(&killed_id).unwrap();
    assert_eq!(view.status, Status::Failed);
    let err = view.error.unwrap();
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

    // Subsequent job runs normally.
    std::fs::write(fake.path().join("mode"), "ok").unwrap();
    let ok_id = new_job_id();
    submit_job(&store, data.path(), &ok_id, "kok").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if store.view(&ok_id).unwrap().status == Status::Succeeded {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    store.shutdown().await;
}
