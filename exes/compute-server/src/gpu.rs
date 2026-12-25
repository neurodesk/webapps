//! What the server knows about the GPU its jobs would get, and when it looks
//! again.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::config::RunnerKind;
use crate::detect;

/// How long checking one image may take at startup and in `doctor`.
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
            GpuState::Refused(error) if old_driver(error) => Some(Problem {
                reason: format!("The NVIDIA driver is too old ({error})"),
                fix: "Update the NVIDIA driver and submit the job again, or restart the server \
                      with --cpu to run much more slowly on the CPU",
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

/// Whether Docker refused the GPU, with this `error`, because an image needs a
/// newer driver.
pub fn old_driver(error: &str) -> bool {
    error.contains("unsatisfied condition: cuda")
}

/// Which image a finding is about: the one that a tool pins, or `None` for the
/// server's own. An image can need a newer driver than another one does.
pub type Pinned = Option<&'static str>;

/// An image that a tool pins, with the tool's `min_cuda`.
pub type PinnedImage = (&'static str, Option<&'static str>);

/// The server's view of the GPU, shared by submissions and running jobs.
#[derive(Debug, Default)]
pub struct Gpu {
    /// The runner, its own image and the pinned images of the tools that use
    /// the GPU; `None` when there is nothing to check.
    source: Option<(RunnerKind, String, Vec<PinnedImage>)>,
    /// What holds for an image that was not tried.
    untried: GpuInfo,
    found: Mutex<HashMap<Pinned, (GpuInfo, Instant)>>,
    checking: tokio::sync::Mutex<()>,
    recheck_after: Duration,
}

impl Gpu {
    /// The GPU that jobs of `runner` would get in its `image` and in the
    /// `pinned` ones, not looked for yet.
    pub fn new(runner: RunnerKind, image: String, pinned: Vec<PinnedImage>) -> Gpu {
        Gpu {
            source: Some((runner, image, pinned)),
            recheck_after: RECHECK_AFTER,
            ..Gpu::fixed(GpuState::Unknown("not checked yet".to_string()))
        }
    }

    /// A state that no check changes, for tests.
    pub fn fixed(state: GpuState) -> Gpu {
        Gpu {
            untried: GpuInfo { state, name: None },
            ..Gpu::default()
        }
    }

    /// Replaces the time a finding stands, for tests.
    pub fn recheck_after(mut self, time: Duration) -> Gpu {
        self.recheck_after = time;
        self
    }

    fn found(&self) -> MutexGuard<'_, HashMap<Pinned, (GpuInfo, Instant)>> {
        self.found.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn images(&self) -> Vec<Pinned> {
        let pinned = self.source.iter().flat_map(|(_, _, pinned)| pinned);
        [None]
            .into_iter()
            .chain(pinned.map(|(image, _)| Some(*image)))
            .collect()
    }

    /// What is known about jobs in this image.
    pub fn info(&self, image: Pinned) -> GpuInfo {
        let found = self.found();
        let info = found.get(&image).map(|(info, _)| info);
        info.unwrap_or(&self.untried).clone()
    }

    /// The server as a whole: a GPU that works in some image, or else the first
    /// confirmed problem.
    pub fn summary(&self) -> GpuInfo {
        let infos: Vec<GpuInfo> = self.images().into_iter().map(|i| self.info(i)).collect();
        let works = infos.iter().find(|info| info.state == GpuState::Works);
        works
            .or_else(|| infos.iter().find(|info| info.problem().is_some()))
            .unwrap_or(&infos[0])
            .clone()
    }

    /// Looks for the GPU in every image, at startup and in `doctor`.
    pub async fn check(&self) {
        for image in self.images() {
            self.look(image, PATIENT).await;
        }
    }

    /// For a job that would use the GPU: looks again unless it works or the
    /// last check is recent, so that a repaired driver or toolkit takes effect
    /// without a restart.
    pub async fn settled(&self, image: Pinned) -> GpuInfo {
        let _one_at_a_time = self.checking.lock().await;
        let settled = self.found().get(&image).is_some_and(|(info, at)| {
            info.state == GpuState::Works || at.elapsed() < self.recheck_after
        });
        if !settled {
            self.look(image, BRIEF).await;
        }
        self.info(image)
    }

    /// Records that Docker refused the GPU to a job's container.
    pub fn refused(&self, image: Pinned, error: String) {
        let info = GpuInfo {
            state: GpuState::Refused(error),
            ..self.info(image)
        };
        self.found().insert(image, (info, Instant::now()));
    }

    async fn look(&self, image: Pinned, limit: Duration) {
        if let Some((runner, own, pinned)) = &self.source {
            let tool = pinned.iter().find(|(pinned, _)| Some(*pinned) == image);
            let min_cuda = tool.and_then(|(_, min_cuda)| *min_cuda);
            let info = detect::gpu_for(*runner, image.unwrap_or(own), min_cuda, limit).await;
            self.found().insert(image, (info, Instant::now()));
        }
    }
}
