//! `apptainer exec` runner.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::process::{run_process, run_with, KillStrategy};
use super::{RunContext, RunFuture, RunOutcome, RunRequest, Runner, RunnerEvent, StatusReporter};
use crate::config::{RunnerKind, ServeConfig};
use crate::detect;
use crate::tools::ToolPaths;

/// Runs the tool inside a `.simg` image with apptainer.
#[derive(Debug, Clone)]
pub struct ApptainerRunner {
    /// Path to the image.
    pub image: PathBuf,
}

/// Builds the `apptainer` arguments for a request.
pub fn apptainer_args(image: &Path, request: &RunRequest) -> Vec<String> {
    exec_args(image, request.gpu, &request.job_dir, &request.argv)
}

fn exec_args(image: &Path, gpu: bool, job_dir: &Path, argv: &[String]) -> Vec<String> {
    let mut args = vec!["exec".to_string(), "--containall".to_string()];
    if gpu {
        args.push("--nv".to_string());
    }
    args.push("-B".to_string());
    args.push(format!("{}:/job", job_dir.display()));
    args.push(image.display().to_string());
    args.extend(argv.iter().cloned());
    args
}

/// Whether Apptainer starts containers with the flags of a job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Start {
    /// It does.
    Works,
    /// It reported this error, so every job fails.
    Fails(String),
    /// The check did not finish within this time; jobs are tried.
    Unknown(Duration),
}

/// What to do when [`Start::Fails`].
pub const START_FIX: &str = "run the server where Apptainer may create isolated containers, which \
     is often not allowed inside another container, or use --runner docker";

/// Runs `true` in the image as a job would run its tool, with an empty folder in
/// place of the job's: the image must not see the files of the server.
pub async fn start(config: &ServeConfig, limit: Duration) -> Start {
    let folder = format!("apptainer-check-{}", crate::api::new_job_id());
    let folder = config.data_dir.join(folder);
    if let Err(error) = std::fs::create_dir(&folder) {
        return Start::Fails(format!("cannot create {}: {error}", folder.display()));
    }
    let start = start_with(config, &folder, limit).await;
    let _ = std::fs::remove_dir_all(&folder);
    start
}

async fn start_with(config: &ServeConfig, folder: &Path, limit: Duration) -> Start {
    /// Lines of the output that are kept for the message.
    const LAST: usize = 100;
    let argv = ["true".to_string()];
    let args = exec_args(Path::new(&config.image), !config.cpu, folder, &argv);
    let last = Arc::new(Mutex::new(VecDeque::new()));
    let kept = last.clone();
    let keep = move |line| {
        let mut last = kept.lock().unwrap_or_else(PoisonError::into_inner);
        last.truncate(LAST - 1);
        last.push_front(line);
        std::future::ready(true)
    };
    let (status, cancel) = (Arc::new(Unreported), CancellationToken::new());
    let kill = KillStrategy::Apptainer;
    let run = run_with("apptainer", &args, keep, status, cancel.clone(), kill);
    tokio::pin!(run);
    let outcome = tokio::select! {
        outcome = &mut run => outcome,
        _ = tokio::time::sleep(limit) => {
            cancel.cancel();
            run.await
        }
    };
    match outcome {
        Ok(RunOutcome::Exited(0)) => Start::Works,
        Ok(RunOutcome::Cancelled) => Start::Unknown(limit),
        Ok(_) => {
            let last = last.lock().unwrap_or_else(PoisonError::into_inner);
            let output: Vec<String> = last.iter().rev().cloned().collect();
            Start::Fails(detect::said(&output.join("\n")))
        }
        Err(error) => Start::Fails(error.to_string()),
    }
}

/// The check belongs to no job whose state could change.
struct Unreported;

impl StatusReporter for Unreported {
    fn report(&self, _event: RunnerEvent) -> std::io::Result<()> {
        Ok(())
    }
}

impl Runner for ApptainerRunner {
    fn kind(&self) -> RunnerKind {
        RunnerKind::Apptainer
    }

    fn paths(&self, _job_dir: &Path) -> ToolPaths {
        ToolPaths::container()
    }

    fn run(&self, request: RunRequest, context: RunContext) -> RunFuture {
        let args = apptainer_args(&self.image, &request);
        Box::pin(
            async move { run_process("apptainer", &args, context, KillStrategy::Apptainer).await },
        )
    }
}
