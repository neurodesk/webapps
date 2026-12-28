//! What the server knows about the GPU its jobs would get, and when it looks
//! again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

#[cfg(test)]
use std::future::Future;
#[cfg(test)]
use std::pin::Pin;

use tokio_util::sync::CancellationToken;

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
            GpuState::Refused(error) if unsupported_gpu(error) => Some(Problem {
                reason: error
                    .strip_prefix("this ")
                    .map_or_else(|| error.clone(), |rest| format!("This {rest}")),
                fix: "Use an NVIDIA GPU of the Turing generation (2018) or newer, or restart the \
                      server with --cpu to run much more slowly on the CPU",
            }),
            GpuState::Refused(error) if torch_cuda_unavailable(error) => Some(Problem {
                reason: format!("PyTorch cannot use the GPU in this image ({error})"),
                fix: "Check that the NVIDIA driver meets the image's CUDA requirement and that \
                      the NVIDIA Container Toolkit is working, or restart the server with --cpu \
                      to run much more slowly on the CPU",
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

/// Whether the GPU cannot be used in this image because the host NVIDIA driver
/// is too old for the image's CUDA runtime (reported by either the NVIDIA
/// Container Toolkit or PyTorch inside the container).
pub fn old_driver(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("unsatisfied condition: cuda")
        || lower.contains("driver on your system is too old")
        || lower.contains("driver version is insufficient")
}

/// Whether the GPU cannot be used in this image because its compute capability
/// is older than the kernels compiled into PyTorch.
pub fn unsupported_gpu(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("no kernel image is available")
        || lower.contains("too old for the pytorch in the image")
}

fn torch_cuda_unavailable(error: &str) -> bool {
    error.starts_with("torch.cuda.is_available() is False")
}

fn probe_for(image: Pinned) -> detect::DockerGpuProbe<'static> {
    if image == Some(crate::tools::histo2mri::IMAGE) {
        detect::DockerGpuProbe::TorchCuda {
            python: crate::tools::histo2mri::PYTHON,
        }
    } else {
        detect::DockerGpuProbe::NvidiaSmi
    }
}

/// Which image a finding is about: the one that a tool pins, or `None` for the
/// server's own. An image can need a newer driver than another one does.
pub type Pinned = Option<&'static str>;

/// An image that a tool pins, with the tool's `min_cuda`.
pub type PinnedImage = (&'static str, Option<&'static str>);

#[cfg(test)]
type ProbeFn = Arc<dyn Fn(Pinned) -> Pin<Box<dyn Future<Output = GpuInfo> + Send>> + Send + Sync>;

/// Tracks an in-flight probe so [`Gpu::shutdown`] can wait for bounded cleanup.
struct ActiveProbe {
    tx: tokio::sync::watch::Sender<usize>,
}

impl ActiveProbe {
    fn enter(tx: &tokio::sync::watch::Sender<usize>) -> Self {
        tx.send_modify(|n| *n += 1);
        Self { tx: tx.clone() }
    }
}

impl Drop for ActiveProbe {
    fn drop(&mut self) {
        self.tx.send_modify(|n| *n = n.saturating_sub(1));
    }
}

/// The server's view of the GPU, shared by submissions and running jobs.
pub struct Gpu {
    /// The runner, its own image and the pinned images of the tools that use
    /// the GPU; `None` when there is nothing to check.
    source: Option<(RunnerKind, String, Vec<PinnedImage>)>,
    /// What holds for an image that was not tried.
    untried: GpuInfo,
    found: Arc<Mutex<HashMap<Pinned, (GpuInfo, Instant)>>>,
    checking: Mutex<HashMap<Pinned, Arc<tokio::sync::Mutex<()>>>>,
    recheck_after: Duration,
    cancel: CancellationToken,
    probe_name: String,
    active_probes: tokio::sync::watch::Sender<usize>,
    #[cfg(test)]
    probe: Option<ProbeFn>,
}

impl Default for Gpu {
    fn default() -> Self {
        let (active_probes, _) = tokio::sync::watch::channel(0usize);
        Self {
            source: None,
            untried: GpuInfo::default(),
            found: Arc::new(Mutex::new(HashMap::new())),
            checking: Mutex::new(HashMap::new()),
            recheck_after: Duration::ZERO,
            cancel: CancellationToken::new(),
            probe_name: format!("neurodesk-compute-gpu-{}", crate::api::new_job_id()),
            active_probes,
            #[cfg(test)]
            probe: None,
        }
    }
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

    /// A configuration may be reused after shutdown. Give each server its own
    /// token, cache, locks and container names. The CLI can still interrupt
    /// startup and wait for cleanup via the parent token and probe counter.
    pub(crate) fn for_server(&self) -> Self {
        Self {
            source: self.source.clone(),
            untried: self.untried.clone(),
            recheck_after: self.recheck_after,
            cancel: self.cancel.child_token(),
            active_probes: self.active_probes.clone(),
            #[cfg(test)]
            probe: self.probe.clone(),
            ..Self::default()
        }
    }

    /// Whether GPU probing has been cancelled for shutdown.
    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Cancels any in-flight GPU probe and waits boundedly for its cleanup to
    /// finish.
    pub async fn shutdown(&self) {
        self.cancel.cancel();
        let mut rx = self.active_probes.subscribe();
        let _ = tokio::time::timeout(
            detect::REMOVAL + Duration::from_secs(3),
            rx.wait_for(|&n| n == 0),
        )
        .await;
    }

    /// Looks for the GPU in every image, at startup and in `doctor`.
    pub async fn check(&self) {
        for image in self.images() {
            if self.cancel.is_cancelled() {
                break;
            }
            let lock = self.lock_for(image);
            let guard = lock.lock_owned().await;
            if self.cancel.is_cancelled() {
                break;
            }
            self.look_locked(image, PATIENT, guard).await;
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
        let base = &self.probe_name;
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
        if self.cancel.is_cancelled() {
            return self.info(image);
        }
        let lock = self.lock_for(image);
        let guard = lock.lock_owned().await;
        if let Some(info) = self.cached_settled(image) {
            return info;
        }
        if self.cancel.is_cancelled() {
            return self.info(image);
        }
        self.look_locked(image, BRIEF, guard).await;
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

    async fn look_locked(
        &self,
        image: Pinned,
        limit: Duration,
        guard: tokio::sync::OwnedMutexGuard<()>,
    ) {
        if self.cancel.is_cancelled() {
            return;
        }
        #[cfg(test)]
        if let Some(probe) = &self.probe {
            let _active = ActiveProbe::enter(&self.active_probes);
            let _guard = guard;
            let info = probe(image).await;
            if !self.cancel.is_cancelled() {
                record_probe(&self.found, image, info);
            }
            return;
        }
        let Some((runner, own, pinned)) = &self.source else {
            return;
        };
        let runner = *runner;
        let target_image = image.unwrap_or(own).to_string();
        let tool = pinned.iter().find(|(pinned, _)| Some(*pinned) == image);
        let min_cuda = tool.and_then(|(_, min_cuda)| *min_cuda);
        let container = self.container_name(image);
        let docker_probe = probe_for(image);
        let cancel = self.cancel.clone();
        let found = Arc::clone(&self.found);
        let active = ActiveProbe::enter(&self.active_probes);
        // Spawn the probe holding its per-image lock and active guard so that
        // dropping the caller (e.g. a cancelled HTTP request) cannot drop the
        // probe before its bounded `docker rm --force` cleanup completes.
        let task = tokio::spawn(async move {
            let _active = active;
            let _guard = guard;
            let info = detect::gpu_for_probe(
                runner,
                &target_image,
                min_cuda,
                limit,
                &container,
                docker_probe,
                &cancel,
            )
            .await;
            if !cancel.is_cancelled() {
                record_probe(&found, image, info);
            }
        });
        let _ = task.await;
    }
}

/// Stores a probe result. An inconclusive `Unknown` result from a repeated
/// check does not overwrite a confirmed "GPU too old for the image" refusal,
/// so a probe timeout cannot send a GPU job to an unsupported card; only
/// `Works` or another confirmed result replaces it.
fn record_probe(found: &Mutex<HashMap<Pinned, (GpuInfo, Instant)>>, image: Pinned, info: GpuInfo) {
    let mut map = found.lock().unwrap_or_else(PoisonError::into_inner);
    let keep_unsupported = matches!(info.state, GpuState::Unknown(_))
        && map.get(&image).is_some_and(
            |(prev, _)| matches!(&prev.state, GpuState::Refused(err) if unsupported_gpu(err)),
        );
    let now = Instant::now();
    if keep_unsupported {
        if let Some((_, at)) = map.get_mut(&image) {
            *at = now;
        }
    } else {
        map.insert(image, (info, now));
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

    #[test]
    fn old_driver_and_torch_problems_produce_clear_diagnostics() {
        let toolkit_old = GpuInfo {
            state: GpuState::Refused("requirement error: unsatisfied condition: cuda>=12.0".into()),
            name: Some("RTX".into()),
        };
        assert!(toolkit_old
            .problem()
            .unwrap()
            .reason
            .starts_with("The NVIDIA driver is too old"));

        let torch_old = GpuInfo {
            state: GpuState::Refused(
                "torch.cuda.is_available() is False (PyTorch CUDA 12.9, requires cuda>=12.0): \
                 The NVIDIA driver on your system is too old (found version 11080)"
                    .into(),
            ),
            name: Some("RTX".into()),
        };
        assert!(torch_old
            .problem()
            .unwrap()
            .reason
            .starts_with("The NVIDIA driver is too old"));

        let torch_old_gpu = GpuInfo {
            state: GpuState::Refused(
                "this GPU (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image \
                 (CUDA error: no kernel image is available for execution on the device)"
                    .into(),
            ),
            name: Some("Tesla V100-SXM2-32GB".into()),
        };
        let gpu_problem = torch_old_gpu.problem().unwrap();
        assert!(
            gpu_problem.reason.starts_with(
                "This GPU (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image"
            ),
            "{gpu_problem:?}"
        );
        assert!(gpu_problem.fix.contains("Turing"), "{gpu_problem:?}");

        let torch_generic = GpuInfo {
            state: GpuState::Refused(
                "torch.cuda.is_available() is False (requires cuda>=12.0)".into(),
            ),
            name: Some("RTX".into()),
        };
        let problem = torch_generic.problem().unwrap();
        assert!(
            problem
                .reason
                .starts_with("PyTorch cannot use the GPU in this image"),
            "{problem:?}"
        );

        assert_eq!(
            probe_for(Some(crate::tools::histo2mri::IMAGE)),
            detect::DockerGpuProbe::TorchCuda {
                python: crate::tools::histo2mri::PYTHON
            }
        );
        assert_eq!(probe_for(None), detect::DockerGpuProbe::NvidiaSmi);
        assert_eq!(
            probe_for(Some(crate::tools::sct::IMAGE)),
            detect::DockerGpuProbe::NvidiaSmi
        );
    }

    #[tokio::test]
    async fn unknown_recheck_does_not_overwrite_unsupported_gpu_refusal_until_works() {
        let step = Arc::new(AtomicUsize::new(0));
        let refused_msg =
            "this GPU (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image \
                           (CUDA error: no kernel image is available for execution on the device)";
        let probe: ProbeFn = {
            let step = Arc::clone(&step);
            Arc::new(move |_| {
                let n = step.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move {
                    match n {
                        0 => GpuInfo {
                            state: GpuState::Refused(refused_msg.to_string()),
                            name: Some("Tesla V100-SXM2-32GB".into()),
                        },
                        1 => GpuInfo {
                            state: GpuState::Unknown("docker timed out after 20s".into()),
                            name: None,
                        },
                        _ => GpuInfo {
                            state: GpuState::Works,
                            name: Some("NVIDIA RTX 5090".into()),
                        },
                    }
                })
            })
        };

        let gpu = Gpu {
            source: Some((
                RunnerKind::Docker,
                "img".into(),
                vec![("histo-img", Some("12.0"))],
            )),
            recheck_after: Duration::from_millis(20),
            probe: Some(probe),
            ..Gpu::fixed(GpuState::Unknown("not checked yet".into()))
        };

        let first = gpu.settled(Some("histo-img")).await;
        assert_eq!(first.state, GpuState::Refused(refused_msg.to_string()));
        assert_eq!(first.name.as_deref(), Some("Tesla V100-SXM2-32GB"));
        assert!(!first.offered());

        tokio::time::sleep(Duration::from_millis(30)).await;
        let second = gpu.settled(Some("histo-img")).await;
        assert_eq!(step.load(Ordering::SeqCst), 2);
        assert_eq!(second.state, GpuState::Refused(refused_msg.to_string()));
        assert_eq!(second.name.as_deref(), Some("Tesla V100-SXM2-32GB"));
        assert!(!second.offered());

        tokio::time::sleep(Duration::from_millis(30)).await;
        let third = gpu.settled(Some("histo-img")).await;
        assert_eq!(step.load(Ordering::SeqCst), 3);
        assert_eq!(third.state, GpuState::Works);
        assert_eq!(third.name.as_deref(), Some("NVIDIA RTX 5090"));
        assert!(third.offered());
    }
}
