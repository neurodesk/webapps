//! `docker run` runner.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::cuda_cache;
use super::process::{run_process, KillStrategy, LateContainerCleanup};
use super::{Recovery, RunContext, RunFuture, RunOutcome, RunRequest, Runner};
use crate::config::RunnerKind;
use crate::detect;
use crate::tools::ToolPaths;

/// File in `<data-dir>` holding exact container names of not-found
/// cancellations whose late-created container may still arrive across restarts.
const LATE_CLEANUP_FILE: &str = "docker-late-cleanup.json";

/// Hard upper bound on persisted pending late-container names per data dir.
const MAX_PENDING_LATE_CONTAINERS: usize = 64;

/// How long a not-found-cancelled container name remains eligible for
/// background re-watching after a restart if Docker does not list it yet.
const LATE_CLEANUP_TTL: Duration = Duration::from_secs(120);

/// Maximum clean restart checks (container still absent) while within TTL.
const MAX_RESTART_CHECKS: u32 = 3;

/// Maximum consecutive failed Docker checks on restart before dropping an entry.
const MAX_FAILED_RESTART_CHECKS: u32 = 5;

/// Per-entry timeout when checking pending late containers during startup.
const LATE_STARTUP_PER_ENTRY: Duration = Duration::from_secs(5);

/// Total time budget for pending late-container checks during startup.
const LATE_STARTUP_BUDGET: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PendingContainer {
    name: String,
    recorded_at: String,
    #[serde(default)]
    checks: u32,
    #[serde(default)]
    failed_checks: u32,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PendingCleanupFile {
    #[serde(default)]
    containers: Vec<PendingContainer>,
}

/// Whether `name` is an exact job container name produced by [`container_name`]
/// with safe identifier characters (no wildcards or prefix patterns).
fn is_valid_container_name(name: &str) -> bool {
    let Some(id) = name.strip_prefix("neurodesk-compute-") else {
        return false;
    };
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn parse_rfc3339(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.with_timezone(&Utc))
}

/// Durable, bounded set of exact container names tied to this server's locked
/// `<data-dir>` for late-arrival cleanup after not-found cancellation.
#[derive(Debug)]
struct LateCleanup {
    path: PathBuf,
    lock: Mutex<()>,
    ttl: Duration,
}

impl LateCleanup {
    fn new(data_dir: &Path, ttl: Duration) -> Self {
        Self {
            path: data_dir.join(LATE_CLEANUP_FILE),
            lock: Mutex::new(()),
            ttl,
        }
    }

    fn load_locked(&self) -> PendingCleanupFile {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return PendingCleanupFile::default();
            }
            Err(error) => {
                tracing::warn!(
                    path = %self.path.display(),
                    %error,
                    "could not read late container cleanup state"
                );
                return PendingCleanupFile::default();
            }
        };
        let parsed: PendingCleanupFile = match serde_json::from_slice(&bytes) {
            Ok(parsed) => parsed,
            Err(error) => {
                tracing::warn!(
                    path = %self.path.display(),
                    %error,
                    "could not parse late container cleanup state"
                );
                return PendingCleanupFile::default();
            }
        };
        let mut containers: Vec<PendingContainer> = Vec::new();
        for entry in parsed.containers {
            if !is_valid_container_name(&entry.name) {
                continue;
            }
            containers.retain(|existing| existing.name != entry.name);
            containers.push(entry);
        }
        if containers.len() > MAX_PENDING_LATE_CONTAINERS {
            let excess = containers.len() - MAX_PENDING_LATE_CONTAINERS;
            containers.drain(0..excess);
        }
        PendingCleanupFile { containers }
    }

    fn save_locked(&self, file: &PendingCleanupFile) -> io::Result<()> {
        if file.containers.is_empty() {
            match std::fs::remove_file(&self.path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error),
            }
        } else {
            crate::durable::write(&self.path, file)
        }
    }

    fn recover_all(&self, program: &str, per_entry: Duration, budget: Duration) -> Vec<String> {
        let _guard = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        if !self.path.exists() {
            return Vec::new();
        }
        let file = self.load_locked();
        if file.containers.is_empty() {
            let _ = self.save_locked(&file);
            return Vec::new();
        }
        let now = Utc::now();
        let deadline = Instant::now() + budget;
        let mut remaining = Vec::new();
        let mut to_watch = Vec::new();
        let mut stop_checking = false;
        for mut entry in file.containers {
            if stop_checking {
                to_watch.push(entry.name.clone());
                remaining.push(entry);
                continue;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                stop_checking = true;
                to_watch.push(entry.name.clone());
                remaining.push(entry);
                continue;
            }
            let limit = per_entry.min(left);
            match super::process::remove_container_blocking(program, &entry.name, limit) {
                Ok(true) => {
                    tracing::info!(
                        container = %entry.name,
                        "removed late Docker container during startup recovery"
                    );
                }
                Ok(false) => {
                    entry.checks = entry.checks.saturating_add(1);
                    entry.failed_checks = 0;
                    let fresh = parse_rfc3339(&entry.recorded_at).is_some_and(|at| {
                        match (now - at).to_std() {
                            Ok(age) => age < self.ttl,
                            Err(_) => true,
                        }
                    });
                    if fresh && entry.checks < MAX_RESTART_CHECKS {
                        to_watch.push(entry.name.clone());
                        remaining.push(entry);
                    }
                }
                Err(error) => {
                    tracing::warn!(
                        container = %entry.name,
                        %error,
                        "could not check late Docker container during startup recovery"
                    );
                    stop_checking = true;
                    entry.failed_checks = entry.failed_checks.saturating_add(1);
                    if entry.failed_checks < MAX_FAILED_RESTART_CHECKS {
                        if error.kind() != io::ErrorKind::NotFound {
                            to_watch.push(entry.name.clone());
                        }
                        remaining.push(entry);
                    }
                }
            }
        }
        if let Err(error) = self.save_locked(&PendingCleanupFile {
            containers: remaining,
        }) {
            tracing::warn!(
                path = %self.path.display(),
                %error,
                "could not persist updated late container cleanup state"
            );
        }
        to_watch
    }
}

impl LateContainerCleanup for LateCleanup {
    fn record(&self, name: &str) -> io::Result<()> {
        if !is_valid_container_name(name) {
            return Ok(());
        }
        let _guard = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        let mut file = self.load_locked();
        file.containers.retain(|entry| entry.name != name);
        file.containers.push(PendingContainer {
            name: name.to_string(),
            recorded_at: Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true),
            checks: 0,
            failed_checks: 0,
        });
        if file.containers.len() > MAX_PENDING_LATE_CONTAINERS {
            let excess = file.containers.len() - MAX_PENDING_LATE_CONTAINERS;
            file.containers.drain(0..excess);
        }
        self.save_locked(&file)
    }

    fn clear(&self, name: &str) {
        let _guard = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        if !self.path.exists() {
            return;
        }
        let mut file = self.load_locked();
        let before = file.containers.len();
        file.containers.retain(|entry| entry.name != name);
        if file.containers.len() != before {
            if let Err(error) = self.save_locked(&file) {
                tracing::warn!(
                    path = %self.path.display(),
                    container = %name,
                    %error,
                    "could not clear late container cleanup entry"
                );
            }
        }
    }
}

/// Runs the tool inside the pinned docker image.
#[derive(Debug, Clone)]
pub struct DockerRunner {
    /// Image reference passed to `docker run`.
    pub image: String,
    /// Server data directory, holding the per-image CUDA JIT cache.
    pub data_dir: PathBuf,
    program: String,
    removal_limit: Duration,
    late: Arc<LateCleanup>,
    pending_watch: Arc<Mutex<Vec<String>>>,
}

impl DockerRunner {
    /// Creates a Docker runner using `docker` on `PATH` and standard timings.
    pub fn new(image: String, data_dir: PathBuf) -> Self {
        let late = Arc::new(LateCleanup::new(&data_dir, LATE_CLEANUP_TTL));
        Self {
            image,
            data_dir,
            program: "docker".to_string(),
            removal_limit: super::process::REMOVAL,
            late,
            pending_watch: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Overrides the `docker` executable path (for tests).
    pub fn with_program(mut self, program: impl Into<String>) -> Self {
        self.program = program.into();
        self
    }

    /// Overrides the container-removal timeout (for tests).
    pub fn with_removal_limit(mut self, limit: Duration) -> Self {
        self.removal_limit = limit;
        self
    }
}

/// Name of the container for a job, so that cancellation can remove it.
pub fn container_name(job_id: &str) -> String {
    format!("neurodesk-compute-{job_id}")
}

/// Builds the `docker` arguments for a request.
pub fn docker_args(image: &str, request: &RunRequest, cache: Option<&Path>) -> Vec<String> {
    let mut args = vec![
        "run".to_string(),
        "--rm".to_string(),
        "--network".to_string(),
        "none".to_string(),
        "--ipc=host".to_string(),
        "--name".to_string(),
        container_name(&request.job_id),
    ];
    // An image can ask Docker's NVIDIA runtime for every GPU, as NeSVoR's does.
    args.extend(match request.gpu {
        true => detect::gpu_args(request.min_cuda),
        false => ["--env", "NVIDIA_VISIBLE_DEVICES=void"]
            .map(String::from)
            .to_vec(),
    });
    if let Some(user) = owner_of(&request.job_dir) {
        args.push("--user".to_string());
        args.push(user);
    }
    args.push("-v".to_string());
    args.push(format!("{}:/job", request.job_dir.display()));
    if let Some(cache_dir) = cache.filter(|_| request.gpu) {
        args.extend(cuda_cache::mount_args("-v", cache_dir));
    }
    match request.image {
        // A pinned scientific runtime is never pulled implicitly mid-job.
        Some(pinned) => args.extend(["--pull=never".to_string(), pinned.to_string()]),
        None => args.push(image.to_string()),
    }
    args.extend(request.argv.iter().cloned());
    args
}

/// `uid:gid` of the directory owner on unix so that files written by the
/// container can be deleted by the server; `None` elsewhere.
fn owner_of(path: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::metadata(path).ok()?;
        Some(format!("{}:{}", metadata.uid(), metadata.gid()))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// Names the reason when Docker did not start the tool. Docker then exits with
/// 125, 126 or 127 and prints its error, `errors`, where the tool would print.
fn explain(outcome: RunOutcome, gpu: bool, errors: &str) -> RunOutcome {
    let RunOutcome::Exited(code @ 125..=127) = outcome else {
        return outcome;
    };
    if let Some(error) = detect::docker_gpu_error(errors).filter(|_| gpu) {
        return RunOutcome::GpuRefused(error);
    }
    if code == 125 && !errors.is_empty() {
        return RunOutcome::Failed {
            code: "tool-failed",
            message: format!(
                "Docker could not start the container: {}",
                detect::said(errors)
            ),
        };
    }
    outcome
}

/// Whether Docker rather than the tool may have printed `line`.
fn from_docker(line: &str) -> bool {
    line.starts_with("docker: ") || detect::docker_gpu_error(line).is_some()
}

impl Runner for DockerRunner {
    fn kind(&self) -> RunnerKind {
        RunnerKind::Docker
    }

    fn paths(&self, _job_dir: &Path) -> ToolPaths {
        ToolPaths::container()
    }

    fn run(&self, request: RunRequest, mut context: RunContext) -> RunFuture {
        let image = self.image.clone();
        let data_dir = self.data_dir.clone();
        let program = self.program.clone();
        let kill = KillStrategy::RemoveContainer {
            name: container_name(&request.job_id),
            limit: self.removal_limit,
            stop: context.detach.clone(),
            late: Some(Arc::clone(&self.late) as Arc<dyn LateContainerCleanup>),
        };
        Box::pin(async move {
            let effective_image = request.image.unwrap_or(&image).to_string();
            let cache =
                cuda_cache::prepare(data_dir, RunnerKind::Docker, effective_image, &request).await;
            let args = docker_args(&image, &request, cache.as_ref().map(|c| c.path.as_path()));
            let (lines, mut printed) = mpsc::unbounded_channel::<String>();
            let sink = std::mem::replace(&mut context.lines, lines);
            let errors = tokio::spawn(async move {
                let mut errors = String::new();
                while let Some(line) = printed.recv().await {
                    if from_docker(&line) {
                        errors.push_str(&line);
                        errors.push('\n');
                    }
                    let _ = sink.send(line);
                }
                errors
            });
            let outcome = run_process(&program, &args, context, kill).await;
            let errors = errors.await.unwrap_or_default();
            let result = match outcome {
                Ok(RunOutcome::TerminationUnconfirmed(reason)) => {
                    let message = if errors.is_empty() {
                        reason
                    } else {
                        format!("{}; {reason}", detect::said(&errors))
                    };
                    Ok(RunOutcome::TerminationUnconfirmed(message))
                }
                Ok(outcome) => Ok(explain(outcome, request.gpu, &errors)),
                Err(error) if errors.is_empty() => Err(error),
                Err(error) => Err(std::io::Error::other(format!(
                    "{}; {error}",
                    detect::said(&errors)
                ))),
            };
            if let Some(cache) = cache {
                if !matches!(result, Ok(RunOutcome::TerminationUnconfirmed(_))) {
                    cache.finish(&result).await;
                }
            }
            result
        })
    }

    fn recover(&self, job_id: &str, _submitted: bool) -> io::Result<Recovery> {
        let name = container_name(job_id);
        if super::process::remove_container_blocking(&self.program, &name, self.removal_limit)? {
            self.late.clear(&name);
        }
        Ok(Recovery::Interrupted)
    }

    fn recover_cancelled(&self, job_id: &str) -> io::Result<()> {
        let name = container_name(job_id);
        if super::process::remove_container_blocking(&self.program, &name, self.removal_limit)? {
            self.late.clear(&name);
        } else {
            // The previous process may have stopped before it could persist
            // a watch. An empty listing does not rule out a pending create.
            self.late.record(&name)?;
        }
        Ok(())
    }

    fn recover_pending(&self) -> io::Result<()> {
        let per_entry = self.removal_limit.min(LATE_STARTUP_PER_ENTRY);
        let budget = self.removal_limit.min(LATE_STARTUP_BUDGET);
        let watch = self.late.recover_all(&self.program, per_entry, budget);
        let mut pending = self
            .pending_watch
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *pending = watch;
        Ok(())
    }

    fn start_pending_cleanup(&self, stop: CancellationToken) {
        let names = {
            let mut pending = self
                .pending_watch
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            std::mem::take(&mut *pending)
        };
        for name in names {
            let program = self.program.clone();
            let late: Arc<dyn LateContainerCleanup> = self.late.clone();
            let stop = stop.clone();
            tokio::spawn(super::process::remove_late_container(
                program,
                name,
                Some(late),
                stop,
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn builds_the_documented_shape() {
        let request = RunRequest {
            job_id: "abc".to_string(),
            job_dir: PathBuf::from("/data/jobs/abc"),
            argv: vec!["nesvor".to_string(), "reconstruct".to_string()],
            job: crate::tools::ValidatedJob {
                tool: "nesvor".to_string(),
                command: "reconstruct".to_string(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: Vec::new() },
                options: serde_json::Map::new(),
                warnings: Vec::new(),
            },
            gpu: true,
            image: None,
            min_cuda: None,
            project: None,
            resume: None,
        };
        let args = docker_args("img", &request, None);
        let joined = args.join(" ");
        assert!(joined.starts_with(
            "run --rm --network none --ipc=host --name neurodesk-compute-abc --gpus all"
        ));
        assert!(joined.ends_with("-v /data/jobs/abc:/job img nesvor reconstruct"));

        let cached = docker_args("img", &request, Some(Path::new("/data/cuda-cache/k"))).join(" ");
        assert!(cached.contains(
            "-v /data/jobs/abc:/job --env CUDA_CACHE_PATH=/cuda-cache --env CUDA_CACHE_MAXSIZE=536870912 -v /data/cuda-cache/k:/cuda-cache img nesvor reconstruct"
        ));

        let cpu_request = RunRequest {
            gpu: false,
            ..request.clone()
        };
        let cpu = docker_args("img", &cpu_request, Some(Path::new("/data/cuda-cache/k"))).join(" ");
        assert!(!cpu.contains("--gpus"));
        assert!(!cpu.contains("CUDA_CACHE_"));
        assert!(!cpu.contains(":/cuda-cache"));
        assert!(cpu.contains("--env NVIDIA_VISIBLE_DEVICES=void -v /data/jobs/abc:/job img"));

        let pinned = RunRequest {
            image: Some("pinned@sha256:abc"),
            min_cuda: Some("12.0"),
            ..request
        };
        let args = docker_args("img", &pinned, None).join(" ");
        assert!(args.contains("--gpus all --env NVIDIA_REQUIRE_CUDA=cuda>=12.0 -v"));
        assert!(args.ends_with("--pull=never pinned@sha256:abc nesvor reconstruct"));
    }

    #[test]
    fn a_container_that_does_not_start_is_explained_and_a_tool_failure_is_not() {
        let refused = "docker: Error response from daemon: could not select device driver \"\" with capabilities: [[gpu]].";
        let error = "could not select device driver \"\" with capabilities: [[gpu]]";
        assert_eq!(
            explain(RunOutcome::Exited(125), true, refused),
            RunOutcome::GpuRefused(error.into())
        );
        // The toolkit's missing library makes Docker exit with 127.
        let library = "nvidia-container-cli: initialization error: load library failed: libnvidia-ml.so.1: no such file or directory";
        assert_eq!(
            explain(RunOutcome::Exited(127), true, library),
            RunOutcome::GpuRefused(library.into())
        );
        assert_eq!(
            explain(
                RunOutcome::Exited(125),
                true,
                "docker: Error response from daemon: No such image: a:1\n"
            ),
            RunOutcome::Failed {
                code: "tool-failed",
                message: "Docker could not start the container: No such image: a:1".into()
            }
        );
        for outcome in [
            RunOutcome::Exited(0),
            RunOutcome::Exited(1),
            RunOutcome::Cancelled,
        ] {
            assert_eq!(explain(outcome.clone(), true, refused), outcome);
        }
        assert_eq!(
            explain(RunOutcome::Exited(125), true, ""),
            RunOutcome::Exited(125)
        );
    }

    #[test]
    fn validates_exact_job_container_names_and_rejects_prefixes_or_patterns() {
        assert!(is_valid_container_name(
            "neurodesk-compute-0123456789abcdef0123456789abcdef"
        ));
        assert!(!is_valid_container_name("neurodesk-compute-gpu-123"));
        for invalid in [
            "",
            "neurodesk-compute-",
            "neurodesk-compute-.*",
            "neurodesk-compute-a|b",
            "neurodesk-compute-a/b",
            "neurodesk-compute-a b",
            "other-1234",
            &format!("neurodesk-compute-{}", "a".repeat(129)),
        ] {
            assert!(
                !is_valid_container_name(invalid),
                "expected invalid name: {invalid}"
            );
        }
    }

    #[test]
    fn late_cleanup_store_bounds_entries_deduplicates_and_removes_file_when_empty() {
        let dir = tempfile::tempdir().unwrap();
        let store = LateCleanup::new(dir.path(), LATE_CLEANUP_TTL);
        for index in 0..(MAX_PENDING_LATE_CONTAINERS + 6) {
            store
                .record(&container_name(&format!("{index:032x}")))
                .unwrap();
        }
        // Recording an existing name deduplicates without growing the list.
        let newest = container_name(&format!("{:032x}", MAX_PENDING_LATE_CONTAINERS + 5));
        store.record(&newest).unwrap();
        let loaded = store.load_locked();
        assert_eq!(loaded.containers.len(), MAX_PENDING_LATE_CONTAINERS);
        assert_eq!(
            loaded.containers.first().unwrap().name,
            container_name(&format!("{:032x}", 6))
        );
        assert_eq!(loaded.containers.last().unwrap().name, newest);

        for entry in &loaded.containers {
            store.clear(&entry.name);
        }
        assert!(!dir.path().join(LATE_CLEANUP_FILE).exists());
    }
}
