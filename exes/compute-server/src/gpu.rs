//! What the server knows about the GPU its jobs would get, and when it looks
//! again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

#[cfg(test)]
use std::future::Future;
#[cfg(test)]
use std::pin::Pin;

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

#[cfg(test)]
type ProbeFn = Arc<dyn Fn(Pinned) -> Pin<Box<dyn Future<Output = GpuInfo> + Send>> + Send + Sync>;

/// The server's view of the GPU, shared by submissions and running jobs.
#[derive(Default)]
pub struct Gpu {
    /// The runner, its own image and the pinned images of the tools that use
    /// the GPU; `None` when there is nothing to check.
    source: Option<(RunnerKind, String, Vec<PinnedImage>)>,
    /// What holds for an image that was not tried.
    untried: GpuInfo,
    found: Mutex<HashMap<Pinned, (GpuInfo, Instant)>>,
    checking: Mutex<HashMap<Pinned, Arc<tokio::sync::Mutex<()>>>>,
    recheck_after: Duration,
    #[cfg(test)]
    probe: Option<ProbeFn>,
}

impl std::fmt::Debug for Gpu {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Gpu")
            .field("source", &self.source)
            .field("untried", &self.untried)
            .field("recheck_after", &self.recheck_after)
            .finish_non_exhaustive()
    }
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

    fn cached_settled(&self, image: Pinned) -> Option<GpuInfo> {
        self.found().get(&image).and_then(|(info, at)| {
            (info.state == GpuState::Works || at.elapsed() < self.recheck_after)
                .then(|| info.clone())
        })
    }

    fn lock_for(&self, image: Pinned) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.checking.lock().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(
            locks
                .entry(image)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn container_name(&self, image: Pinned) -> String {
        let base = detect::test_container();
        let Some((_, _, pinned)) = &self.source else {
            return base.to_string();
        };
        match image.and_then(|img| pinned.iter().position(|(p, _)| *p == img)) {
            Some(index) => format!("{base}-{index}"),
            None => base.to_string(),
        }
    }

    /// For a job that would use the GPU: looks again unless it works or the
    /// last check is recent, so that a repaired driver or toolkit takes effect
    /// without a restart. Settled images return without waiting, and distinct
    /// images check independently so one slow image does not stall another.
    pub async fn settled(&self, image: Pinned) -> GpuInfo {
        if let Some(info) = self.cached_settled(image) {
            return info;
        }
        let lock = self.lock_for(image);
        let _one_at_a_time = lock.lock().await;
        if let Some(info) = self.cached_settled(image) {
            return info;
        }
        self.look(image, BRIEF).await;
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
        #[cfg(test)]
        if let Some(probe) = &self.probe {
            let info = probe(image).await;
            self.found().insert(image, (info, Instant::now()));
            return;
        }
        if let Some((runner, own, pinned)) = &self.source {
            let tool = pinned.iter().find(|(pinned, _)| Some(*pinned) == image);
            let min_cuda = tool.and_then(|(_, min_cuda)| *min_cuda);
            let container = self.container_name(image);
            let info =
                detect::gpu_for_named(*runner, image.unwrap_or(own), min_cuda, limit, &container)
                    .await;
            self.found().insert(image, (info, Instant::now()));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[tokio::test]
    async fn slow_gpu_check_for_one_image_does_not_block_another_image() {
        let slow_started = Arc::new(tokio::sync::Notify::new());
        let slow_release = Arc::new(tokio::sync::Notify::new());
        let calls_none = Arc::new(AtomicUsize::new(0));
        let calls_pinned = Arc::new(AtomicUsize::new(0));

        let probe: ProbeFn = {
            let slow_started = Arc::clone(&slow_started);
            let slow_release = Arc::clone(&slow_release);
            let calls_none = Arc::clone(&calls_none);
            let calls_pinned = Arc::clone(&calls_pinned);
            Arc::new(move |image| {
                let slow_started = Arc::clone(&slow_started);
                let slow_release = Arc::clone(&slow_release);
                let calls_none = Arc::clone(&calls_none);
                let calls_pinned = Arc::clone(&calls_pinned);
                Box::pin(async move {
                    if image.is_none() {
                        calls_none.fetch_add(1, Ordering::SeqCst);
                        slow_started.notify_one();
                        slow_release.notified().await;
                        GpuInfo {
                            state: GpuState::Unknown("slow".into()),
                            name: None,
                        }
                    } else {
                        calls_pinned.fetch_add(1, Ordering::SeqCst);
                        GpuInfo {
                            state: GpuState::Works,
                            name: Some("Fast GPU".into()),
                        }
                    }
                })
            })
        };

        let gpu = Arc::new(Gpu {
            source: Some((
                RunnerKind::Docker,
                "slow-img".into(),
                vec![("fast-img", None)],
            )),
            recheck_after: RECHECK_AFTER,
            probe: Some(probe),
            ..Gpu::fixed(GpuState::Unknown("not checked yet".into()))
        });

        // Start a hung GPU check on image None.
        let slow_task = {
            let gpu = Arc::clone(&gpu);
            tokio::spawn(async move { gpu.settled(None).await })
        };
        // Also start a duplicate check on image None to confirm same-image coalescing.
        slow_started.notified().await;
        let dup_task = {
            let gpu = Arc::clone(&gpu);
            tokio::spawn(async move { gpu.settled(None).await })
        };

        // While image None is blocked, another unsettled image checks immediately.
        let fast = tokio::time::timeout(Duration::from_secs(2), gpu.settled(Some("fast-img")))
            .await
            .expect("pinned image was blocked by slow check of another image");
        assert_eq!(fast.state, GpuState::Works);
        assert_eq!(calls_pinned.load(Ordering::SeqCst), 1);

        // And a settled Works image returns immediately without probing again.
        let cached = tokio::time::timeout(Duration::from_secs(2), gpu.settled(Some("fast-img")))
            .await
            .expect("settled Works image was blocked");
        assert_eq!(cached.state, GpuState::Works);
        assert_eq!(calls_pinned.load(Ordering::SeqCst), 1);

        slow_release.notify_waiters();
        let _ = slow_task.await.unwrap();
        let _ = dup_task.await.unwrap();
        assert_eq!(
            calls_none.load(Ordering::SeqCst),
            1,
            "same-image concurrent checks should coalesce"
        );
    }
}
