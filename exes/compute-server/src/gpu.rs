//! What the server knows about the GPU its jobs would get, and when it looks
//! again.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::config::RunnerKind;
use crate::detect;

/// How long the test container may take to start at startup and in `doctor`.
const PATIENT: Duration = Duration::from_secs(60);
/// The same while a client waits for the answer to its submission.
const BRIEF: Duration = Duration::from_secs(20);
/// How long a finding other than a working GPU stands before a submission
/// makes the server look again.
const RECHECK_AFTER: Duration = Duration::from_secs(10);

/// Whether jobs can use a GPU.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum GpuState {
    /// This server gives its jobs none: `--cpu`, simulated and cluster jobs.
    #[default]
    NotUsed,
    /// `nvidia-smi` listed it where jobs run.
    Works,
    /// The check did not settle it, for this reason. Jobs get the GPU and are tried.
    Unknown(String),
    /// Confirmed that there is none, in `nvidia-smi`'s words.
    Missing(String),
    /// Docker refused to pass it to a container, in Docker's words.
    Refused(String),
}

/// The GPU that jobs get, or why they get none.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GpuInfo {
    /// Whether jobs can use it.
    pub state: GpuState,
    /// Device name when known, also of one that jobs cannot use.
    pub name: Option<String>,
}

/// Why no job can use a GPU here, and what to do about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    /// What is wrong, with the error of the tool that found it.
    pub reason: String,
    /// What the operator can do.
    pub fix: &'static str,
}

impl GpuInfo {
    /// Whether jobs are given the GPU: not when they confirmedly cannot use it.
    pub fn offered(&self) -> bool {
        matches!(self.state, GpuState::Works | GpuState::Unknown(_))
    }

    /// The confirmed problem, if there is one.
    pub fn problem(&self) -> Option<Problem> {
        match &self.state {
            GpuState::Missing(error) => Some(Problem {
                reason: format!("No NVIDIA GPU was detected ({error})"),
                fix: "Start the server on a machine with an NVIDIA GPU and a working driver, \
                      or restart it with --cpu to run much more slowly on the CPU",
            }),
            GpuState::Refused(error) => Some(Problem {
                reason: format!("Docker cannot pass the GPU to containers ({error})"),
                fix: "Check the NVIDIA driver, install the NVIDIA Container Toolkit, restart \
                      Docker and submit the job again, or restart the server with --cpu to run \
                      much more slowly on the CPU",
            }),
            GpuState::NotUsed | GpuState::Works | GpuState::Unknown(_) => None,
        }
    }
}

/// The server's view of the GPU, shared by submissions and running jobs.
#[derive(Debug, Default)]
pub struct Gpu {
    /// The runner and the images of the tools that use the GPU; `None` when
    /// there is nothing to check.
    source: Option<(RunnerKind, Vec<String>)>,
    found: Mutex<(GpuInfo, Option<Instant>)>,
    checking: tokio::sync::Mutex<()>,
    recheck_after: Duration,
}

impl Gpu {
    /// The GPU that jobs of `runner` would get, not looked for yet. Docker is
    /// tried with the first of `images` that is present.
    pub fn new(runner: RunnerKind, images: Vec<String>) -> Gpu {
        Gpu {
            source: Some((runner, images)),
            recheck_after: RECHECK_AFTER,
            ..Gpu::fixed(GpuState::Unknown("not checked yet".to_string()))
        }
    }

    /// A state that no check changes, for tests.
    pub fn fixed(state: GpuState) -> Gpu {
        Gpu {
            found: Mutex::new((GpuInfo { state, name: None }, None)),
            ..Gpu::default()
        }
    }

    /// Replaces the time a finding stands, for tests.
    pub fn recheck_after(mut self, time: Duration) -> Gpu {
        self.recheck_after = time;
        self
    }

    fn found(&self) -> MutexGuard<'_, (GpuInfo, Option<Instant>)> {
        self.found.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What the last check found.
    pub fn info(&self) -> GpuInfo {
        self.found().0.clone()
    }

    /// Looks for the GPU, at startup and in `doctor`.
    pub async fn check(&self) {
        self.look(PATIENT).await;
    }

    /// For a job that would use the GPU: looks again unless it works or the
    /// last check is recent, so that a repaired driver or toolkit takes effect
    /// without a restart.
    pub async fn settled(&self) -> GpuInfo {
        let _one_at_a_time = self.checking.lock().await;
        let settled = {
            let (info, at) = &*self.found();
            info.state == GpuState::Works || at.is_some_and(|at| at.elapsed() < self.recheck_after)
        };
        if !settled {
            self.look(BRIEF).await;
        }
        self.info()
    }

    /// Records that Docker refused the GPU to a job's container.
    pub fn refused(&self, error: String) {
        let mut found = self.found();
        found.0.state = GpuState::Refused(error);
        found.1 = Some(Instant::now());
    }

    async fn look(&self, limit: Duration) {
        if let Some((runner, images)) = &self.source {
            let info = detect::gpu_for(*runner, images, limit).await;
            *self.found() = (info, Some(Instant::now()));
        }
    }
}
