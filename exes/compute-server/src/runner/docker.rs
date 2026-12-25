//! `docker run` runner.

use std::path::{Path, PathBuf};

use tokio::sync::mpsc;

use super::cuda_cache::{self, Lease};
use super::process::{run_process, KillStrategy};
use super::{RunContext, RunFuture, RunOutcome, RunRequest, Runner};
use crate::config::RunnerKind;
use crate::detect;
use crate::tools::ToolPaths;

/// Runs the tool inside the pinned docker image.
#[derive(Debug, Clone)]
pub struct DockerRunner {
    /// Image reference passed to `docker run`.
    pub image: String,
    /// Server data directory, holding the per-image CUDA JIT cache.
    pub data_dir: PathBuf,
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
        args.extend([
            "--env".to_string(),
            format!("CUDA_CACHE_PATH={}", cuda_cache::CONTAINER_PATH),
            "--env".to_string(),
            format!("CUDA_CACHE_MAXSIZE={}", cuda_cache::MAX_SIZE_BYTES),
            "-v".to_string(),
            format!("{}:{}", cache_dir.display(), cuda_cache::CONTAINER_PATH),
        ]);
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
        let effective_image = request.image.unwrap_or(&self.image);
        let lease = cuda_cache::prepare(
            &self.data_dir,
            RunnerKind::Docker,
            effective_image,
            None,
            &request,
        );
        let args = docker_args(&self.image, &request, lease.as_ref().map(Lease::path));
        let kill = KillStrategy::RemoveContainer {
            name: container_name(&request.job_id),
            limit: super::process::REMOVAL,
        };
        Box::pin(async move {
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
            let outcome = run_process("docker", &args, context, kill).await;
            let errors = errors.await.unwrap_or_default();
            let result = match outcome {
                Ok(outcome) => Ok(explain(outcome, request.gpu, &errors)),
                Err(error) if errors.is_empty() => Err(error),
                Err(error) => Err(std::io::Error::other(format!(
                    "{}; {error}",
                    detect::said(&errors)
                ))),
            };
            if let Some(lease) = lease {
                lease.finish(&result);
            }
            result
        })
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
            min_cuda: Some("13.0"),
            ..request
        };
        let args = docker_args("img", &pinned, None).join(" ");
        assert!(args.contains("--gpus all --env NVIDIA_REQUIRE_CUDA=cuda>=13.0 -v"));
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
}
