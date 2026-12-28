//! Detection of runners, GPUs and images on the host.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::config::RunnerKind;
use crate::gpu::{GpuInfo, GpuState};

/// Result of running a probe command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Probe {
    /// Whether the command exited with status 0.
    pub ok: bool,
    /// The exit status, unless the command did not start or was stopped.
    pub code: Option<i32>,
    /// Captured stdout (and stderr on failure).
    pub output: String,
}

/// Finds `name` on `PATH` (also `name.exe` on Windows).
pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let candidates: Vec<String> = if cfg!(windows) {
        vec![
            format!("{name}.exe"),
            format!("{name}.cmd"),
            name.to_string(),
        ]
    } else {
        vec![name.to_string()]
    };
    for dir in std::env::split_paths(&path) {
        for candidate in &candidates {
            let full = dir.join(candidate);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

/// Runs `program args…` with a timeout and captures its output.
pub async fn probe(program: &str, args: &[&str], timeout: Duration) -> Probe {
    let command = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(timeout, command).await {
        Ok(Ok(output)) => {
            let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
            if !output.status.success() {
                text.push_str(&String::from_utf8_lossy(&output.stderr));
            }
            Probe {
                ok: output.status.success(),
                code: output.status.code(),
                output: text.trim().to_string(),
            }
        }
        Ok(Err(error)) => Probe {
            ok: false,
            code: None,
            output: error.to_string(),
        },
        Err(_) => Probe {
            ok: false,
            code: None,
            output: format!("{program} timed out after {}s", timeout.as_secs()),
        },
    }
}

/// Dropping the probe kills the CLI via kill_on_drop. A Docker client can
/// leave its container running, so docker_gpu also removes it by name.
async fn probe_cancellable(
    program: &str,
    args: &[&str],
    timeout: Duration,
    cancel: &CancellationToken,
) -> Probe {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Probe {
            ok: false,
            code: None,
            output: "interrupted".into(),
        },
        result = probe(program, args, timeout) => result,
    }
}

/// What `nvidia-smi` is asked: one GPU name per line.
const LIST_GPUS: [&str; 2] = ["--query-gpu=name", "--format=csv,noheader"];

/// What an NVIDIA driver leaves on a host whose `nvidia-smi` is not on `PATH`.
const NVIDIA_TRACES: [&str; 3] = [
    "/proc/driver/nvidia/version",
    "/dev/nvidiactl",
    "/usr/lib/wsl/lib/nvidia-smi",
];

/// How long removing a test container may take, on top of the check's limit.
pub const REMOVAL: Duration = Duration::from_secs(5);

/// How a Docker probe verifies that an image can use the GPU.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockerGpuProbe<'a> {
    /// Run `nvidia-smi --query-gpu=name --format=csv,noheader`.
    NvidiaSmi,
    /// Run `<python> -c ...` inside the image to verify `torch.cuda.is_available()`.
    /// Needed when NVIDIA Container Toolkit CDI mode ignores `NVIDIA_REQUIRE_CUDA`
    /// so `nvidia-smi` succeeds on an older host driver while PyTorch falls back
    /// to CPU.
    TorchCuda {
        /// Path to the Python interpreter inside the image.
        python: &'a str,
    },
}

/// Python snippet executed by [`DockerGpuProbe::TorchCuda`].
/// Runs a tiny GPU calculation after `torch.cuda.is_available()` so older GPUs
/// without compiled kernels in the wheel fall back to CPU (`unavailable`)
/// instead of failing mid-job. Prints `NEURODESK_TORCH_CUDA=available` (and
/// optional device name) only after the calculation succeeds; prints
/// `NEURODESK_TORCH_CUDA=unavailable` when CUDA is unavailable or has no kernel
/// image for the device; re-raises any other error (such as temporary OOM) so
/// the caller treats it as `Unknown`.
pub const TORCH_CUDA_PROBE: &str = concat!(
    "import torch\n",
    "if torch.cuda.is_available():\n",
    "    first = ''\n",
    "    try:\n",
    "        name = torch.cuda.get_device_name(0)\n",
    "        if name:\n",
    "            first = (str(name).splitlines() or [''])[0].strip()\n",
    "    except Exception:\n",
    "        pass\n",
    "    try:\n",
    "        (torch.ones(4, device='cuda') + 1).sum().item()\n",
    "    except Exception as exc:\n",
    "        msg = ' '.join(str(exc).splitlines()).strip()\n",
    "        if 'no kernel image is available' in msg.lower():\n",
    "            print('NEURODESK_TORCH_CUDA=unavailable')\n",
    "            if first:\n",
    "                print('NEURODESK_TORCH_DEVICE=' + first)\n",
    "            cuda = getattr(getattr(torch, 'version', None), 'cuda', None)\n",
    "            if cuda:\n",
    "                cver = (str(cuda).splitlines() or [''])[0].strip()\n",
    "                if cver:\n",
    "                    print('NEURODESK_TORCH_VERSION_CUDA=' + cver)\n",
    "            if msg:\n",
    "                print('NEURODESK_TORCH_ERROR=' + msg)\n",
    "        else:\n",
    "            raise\n",
    "    else:\n",
    "        print('NEURODESK_TORCH_CUDA=available')\n",
    "        if first:\n",
    "            print('NEURODESK_TORCH_DEVICE=' + first)\n",
    "else:\n",
    "    print('NEURODESK_TORCH_CUDA=unavailable')\n",
    "    cuda = getattr(getattr(torch, 'version', None), 'cuda', None)\n",
    "    if cuda:\n",
    "        first = (str(cuda).splitlines() or [''])[0].strip()\n",
    "        if first:\n",
    "            print('NEURODESK_TORCH_VERSION_CUDA=' + first)\n",
    "    try:\n",
    "        torch.cuda.init()\n",
    "    except Exception as exc:\n",
    "        msg = ' '.join(str(exc).splitlines()).strip()\n",
    "        if msg:\n",
    "            print('NEURODESK_TORCH_ERROR=' + msg)\n",
);

/// What gives a container the GPUs. With `min_cuda` ([`Tool::min_cuda`]) the
/// NVIDIA toolkit refuses an older driver, with which the tool would run on the
/// CPU and nobody would know. The toolkit does not look at it in its CDI modes.
///
/// [`Tool::min_cuda`]: crate::tools::Tool::min_cuda
pub fn gpu_args(min_cuda: Option<&str>) -> Vec<String> {
    let mut args = vec!["--gpus".to_string(), "all".to_string()];
    if let Some(version) = min_cuda {
        args.push("--env".to_string());
        args.push(format!("NVIDIA_REQUIRE_CUDA=cuda>={version}"));
    }
    args
}

/// The daemon can still be creating a probe after the CLI was stopped.
/// Retry only its exact name, sharing a single deadline across attempts.
async fn remove_probe(name: &str) {
    let start = Instant::now();
    let mut delay = Duration::from_millis(100);
    loop {
        let left = REMOVAL.saturating_sub(start.elapsed());
        let result = probe("docker", &["rm", "--force", name], left).await;
        if result.ok {
            return;
        }
        if start.elapsed() + delay >= REMOVAL {
            tracing::warn!(container = name, error = %said(&result.output), "could not confirm GPU probe cleanup");
            return;
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_millis(500));
    }
}

/// The GPU that jobs of `runner` get in `image`, as far as `limit` allows to find out.
pub async fn gpu_for(
    runner: RunnerKind,
    image: &str,
    min_cuda: Option<&str>,
    limit: Duration,
) -> GpuInfo {
    gpu_for_named(runner, image, min_cuda, limit, test_container()).await
}

/// [`gpu_for`] with an explicit test-container name so checks of distinct
/// images can run concurrently without contending on one container name.
pub async fn gpu_for_named(
    runner: RunnerKind,
    image: &str,
    min_cuda: Option<&str>,
    limit: Duration,
    container: &str,
) -> GpuInfo {
    gpu_for_probe(
        runner,
        image,
        min_cuda,
        limit,
        container,
        DockerGpuProbe::NvidiaSmi,
        &CancellationToken::new(),
    )
    .await
}

/// [`gpu_for_named`] with an explicit Docker probe kind and cancellation token.
/// When `cancel` fires while the probe container is running, the `docker`
/// client is killed and the exact probe container `container` is removed with a
/// bounded `docker rm --force`.
pub async fn gpu_for_probe(
    runner: RunnerKind,
    image: &str,
    min_cuda: Option<&str>,
    limit: Duration,
    container: &str,
    docker_probe: DockerGpuProbe<'_>,
    cancel: &CancellationToken,
) -> GpuInfo {
    match runner {
        RunnerKind::Docker => {
            docker_gpu(image, min_cuda, limit, container, docker_probe, cancel).await
        }
        RunnerKind::Apptainer | RunnerKind::Native => host_gpu_cancellable(cancel).await,
        RunnerKind::Simulate | RunnerKind::Slurm => GpuInfo::default(),
    }
}

/// The name of this process's test container. It is random, because servers in
/// containers can share a daemon and a process ID: whatever has this name was
/// started here and may be removed.
pub fn test_container() -> &'static str {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| format!("neurodesk-compute-gpu-{}", crate::api::new_job_id()))
}

/// Lists the GPUs in a container started like a job's. What Docker reports
/// about itself is not enough: a listed NVIDIA runtime or device can fail, and
/// a GPU can work without a listing.
async fn docker_gpu(
    image: &str,
    min_cuda: Option<&str>,
    limit: Duration,
    name: &str,
    docker_probe: DockerGpuProbe<'_>,
    cancel: &CancellationToken,
) -> GpuInfo {
    let start = Instant::now();
    let left = || limit.saturating_sub(start.elapsed());
    if cancel.is_cancelled() {
        return GpuInfo {
            state: GpuState::Unknown("interrupted".to_string()),
            name: None,
        };
    }
    let (host, info) = tokio::join!(
        host_gpu_cancellable(cancel),
        probe_cancellable("docker", &["info"], left(), cancel)
    );
    let unknown = |reason: String| GpuInfo {
        state: GpuState::Unknown(reason),
        name: host.name.clone(),
    };
    if cancel.is_cancelled() {
        return unknown("interrupted".to_string());
    }
    if !info.ok {
        return unknown(format!("Docker does not answer: {}", said(&info.output)));
    }
    let here = hostname().is_some_and(|host_name| docker_runs_on(&info.output, &host_name));
    if here && matches!(host.state, GpuState::Missing(_)) && !docker_lists_nvidia(&info.output) {
        return host;
    }
    let present = probe_cancellable("docker", &["image", "inspect", image], left(), cancel).await;
    if cancel.is_cancelled() {
        return unknown("interrupted".to_string());
    }
    if !present.ok {
        return unknown(match present.code {
            Some(_) => "the image to try it with is not present".to_string(),
            None => said(&present.output),
        });
    }
    let mut args = vec!["run", "--rm", "--name", name, "--pull=never"];
    args.extend(["--network", "none"]);
    let gpus = gpu_args(min_cuda);
    args.extend(gpus.iter().map(String::as_str));
    match docker_probe {
        DockerGpuProbe::NvidiaSmi => {
            args.extend(["--entrypoint", "nvidia-smi", image]);
            args.extend(LIST_GPUS);
        }
        DockerGpuProbe::TorchCuda { python } => {
            args.extend(["--entrypoint", python, image, "-c", TORCH_CUDA_PROBE]);
        }
    }
    let container = probe_cancellable("docker", &args, left(), cancel).await;
    // The limit or interruption stops only the client. Remove this exact
    // unique probe container with a bounded timeout (unlinked from `cancel`,
    // since cleanup must run on shutdown/SIGTERM).
    if container.code.is_none() || container.output.contains(name) {
        remove_probe(name).await;
    }
    if cancel.is_cancelled() {
        return unknown("interrupted".to_string());
    }
    let refusal = docker_gpu_error(&container.output).filter(|_| !container.ok);
    let found = match refusal {
        Some(error) => GpuInfo {
            state: GpuState::Refused(error),
            name: None,
        },
        None => match docker_probe {
            DockerGpuProbe::NvidiaSmi => listed(&container),
            DockerGpuProbe::TorchCuda { .. } => {
                parse_torch_cuda(&container, min_cuda, host.name.as_deref())
            }
        },
    };
    GpuInfo {
        name: found.name.or(host.name),
        ..found
    }
}

/// The GPU that `nvidia-smi` lists on this host.
pub async fn host_gpu() -> GpuInfo {
    host_gpu_cancellable(&CancellationToken::new()).await
}

async fn host_gpu_cancellable(cancel: &CancellationToken) -> GpuInfo {
    if which("nvidia-smi").is_some() {
        let smi =
            probe_cancellable("nvidia-smi", &LIST_GPUS, Duration::from_secs(10), cancel).await;
        return listed(&smi);
    }
    let trace = NVIDIA_TRACES.iter().find(|path| Path::new(path).exists());
    let state = match trace {
        Some(path) => {
            GpuState::Unknown(format!("nvidia-smi is not on PATH, although {path} exists"))
        }
        None => GpuState::Missing("nvidia-smi is not installed".to_string()),
    };
    GpuInfo { state, name: None }
}

/// Interprets the output of [`DockerGpuProbe::TorchCuda`].
/// Requires affirmative `NEURODESK_TORCH_CUDA=available` on a zero exit status
/// to report [`GpuState::Works`]; confirmed `unavailable` maps to
/// [`GpuState::Refused`]; every other failure or unexpected output maps to
/// [`GpuState::Unknown`] so transient failures are not cached indefinitely.
fn parse_torch_cuda(
    probe: &Probe,
    min_cuda: Option<&str>,
    fallback_device: Option<&str>,
) -> GpuInfo {
    if !probe.ok {
        return GpuInfo {
            state: GpuState::Unknown(said(&probe.output)),
            name: None,
        };
    }
    let mut status: Option<&str> = None;
    let mut device: Option<String> = None;
    let mut torch_cuda: Option<String> = None;
    let mut error: Option<String> = None;
    for raw in probe.output.lines() {
        let line = raw.trim();
        if let Some(value) = line.strip_prefix("NEURODESK_TORCH_CUDA=") {
            status = Some(value.trim());
        } else if let Some(value) = line.strip_prefix("NEURODESK_TORCH_DEVICE=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                device = Some(trimmed.to_string());
            }
        } else if let Some(value) = line.strip_prefix("NEURODESK_TORCH_VERSION_CUDA=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                torch_cuda = Some(trimmed.to_string());
            }
        } else if let Some(value) = line.strip_prefix("NEURODESK_TORCH_ERROR=") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                error = Some(trimmed.to_string());
            }
        }
    }
    match status {
        Some("available") => GpuInfo {
            state: GpuState::Works,
            name: device,
        },
        Some("unavailable") => GpuInfo {
            state: GpuState::Refused(torch_unavailable_reason(
                error.as_deref(),
                device.as_deref().or(fallback_device),
                torch_cuda.as_deref(),
                min_cuda,
            )),
            name: device,
        },
        _ => {
            let reason = if probe.output.is_empty() {
                "PyTorch GPU check produced no output".to_string()
            } else {
                format!(
                    "PyTorch GPU check did not report CUDA availability ({})",
                    said(&probe.output)
                )
            };
            GpuInfo {
                state: GpuState::Unknown(reason),
                name: None,
            }
        }
    }
}

fn torch_unavailable_reason(
    error: Option<&str>,
    device: Option<&str>,
    torch_cuda: Option<&str>,
    min_cuda: Option<&str>,
) -> String {
    let concise_error = error.map(|err| {
        let err = err
            .split_once(". Please update your GPU driver")
            .map_or(err, |(head, _)| head);
        let err = err
            .split_once("CUDA kernel errors might be asynchronously reported")
            .map_or(err, |(head, _)| head);
        let err = err
            .split_once("For debugging consider passing CUDA_LAUNCH_BLOCKING")
            .map_or(err, |(head, _)| head);
        err.trim().trim_end_matches('.')
    });
    if let Some(err) = concise_error.filter(|e| {
        e.to_ascii_lowercase()
            .contains("no kernel image is available")
    }) {
        let gpu = match device.filter(|d| !d.is_empty()) {
            Some(name) => format!("this GPU ({name})"),
            None => "this GPU".to_string(),
        };
        let raw = format!("{gpu} is too old for the PyTorch in the image ({err})");
        let short: String = raw.chars().take(300).collect();
        return short.trim_end_matches('.').to_string();
    }
    let req = match (torch_cuda, min_cuda) {
        (Some(built), Some(min)) => format!("PyTorch CUDA {built}, requires cuda>={min}"),
        (Some(built), None) => format!("PyTorch CUDA {built}"),
        (None, Some(min)) => format!("requires cuda>={min}"),
        (None, None) => String::new(),
    };
    let raw = match (concise_error.filter(|e| !e.is_empty()), req.is_empty()) {
        (Some(err), false) => format!("torch.cuda.is_available() is False ({req}): {err}"),
        (Some(err), true) => format!("torch.cuda.is_available() is False: {err}"),
        (None, false) => format!("torch.cuda.is_available() is False ({req})"),
        (None, true) => "torch.cuda.is_available() is False".to_string(),
    };
    let short: String = raw.chars().take(300).collect();
    short.trim_end_matches('.').to_string()
}

/// Reads an `nvidia-smi` run. It exits with 9 when the driver is not loaded and
/// says so when it finds no device; other failures do not rule a GPU out.
fn listed(smi: &Probe) -> GpuInfo {
    let none = smi.code == Some(9) || smi.output.contains("No devices were found");
    let name = smi.output.lines().next().map(str::trim);
    match name.filter(|name| !name.is_empty() && smi.ok) {
        _ if none => GpuInfo {
            state: GpuState::Missing(said(&smi.output)),
            name: None,
        },
        Some(name) => GpuInfo {
            state: GpuState::Works,
            name: Some(name.to_string()),
        },
        None => GpuInfo {
            state: GpuState::Unknown(said(&smi.output)),
            name: None,
        },
    }
}

/// The line of a command's `output` that says what went wrong, for a message:
/// Docker's own error, or else the last one marked as an error, as Apptainer's
/// are (including the cause lines of a multi-line Apptainer `extract command
/// failed` FATAL message), or else the last line.
pub fn said(output: &str) -> String {
    let all: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let owned;
    let line = if let Some(line) = all.iter().find_map(|line| line.strip_prefix("docker: ")) {
        line
    } else if let Some((index, level, error)) =
        all.iter().enumerate().rev().find_map(|(index, line)| {
            let (level, error) = line.split_once(':')?;
            let level = level.trim_end();
            let marked = matches!(level, "FATAL" | "ERROR") && !error.is_empty();
            marked.then(|| (index, level, error.trim_start()))
        })
    {
        if level == "FATAL"
            && (error.contains("extract command failed")
                || (error.starts_with("while extracting ") && error.ends_with(':')))
        {
            owned = extract_error(error, &all[index + 1..]);
            owned.as_str()
        } else {
            error
        }
    } else {
        all.last().copied().unwrap_or("no output")
    };
    let line = line
        .strip_prefix("Error response from daemon: ")
        .unwrap_or(line);
    let line = line.strip_suffix(": unknown.").unwrap_or(line);
    let line = line.trim_end_matches('.');
    shorten(line, 300).trim_end_matches('.').to_string()
}

/// Shortens a single-line error message to at most `limit` characters while
/// preserving both the leading operation context and the trailing root cause
/// (such as `: no space left on device` at the end of a long Docker layer or
/// container extraction error).
fn shorten(line: &str, limit: usize) -> String {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= limit {
        return line.to_string();
    }
    const SEP: &str = " ... ";
    let sep_len = SEP.chars().count();
    let tail_len = (limit - sep_len) * 3 / 5;
    let head_len = limit - sep_len - tail_len;
    let head: String = chars[..head_len].iter().collect();
    let tail: String = chars[chars.len() - tail_len..].iter().collect();
    let combined = format!("{}{SEP}{}", head.trim_end(), tail.trim_start());
    let lower = line.to_ascii_lowercase();
    let combined_lower = combined.to_ascii_lowercase();
    for needle in ["no space left on device", "disk quota exceeded"] {
        if combined_lower.contains(needle) {
            continue;
        }
        if let Some(byte_pos) = lower.find(needle) {
            let start = line[..byte_pos]
                .rfind(": ")
                .map(|index| index + 2)
                .filter(|&index| line[index..byte_pos].chars().count() + needle.len() <= tail_len)
                .unwrap_or(byte_pos);
            let snippet: String = line[start..].chars().take(tail_len).collect();
            let snippet = snippet.trim_start();
            let head_budget = limit.saturating_sub(sep_len + snippet.chars().count());
            let short_head: String = chars[..head_budget].iter().collect();
            return format!("{}{SEP}{snippet}", short_head.trim_end());
        }
    }
    combined
}

/// Extracts the failure lines of Apptainer's extraction header (starting
/// right after `extract command failed:` when present and not a
/// warning, plus following lines), dropping inner container warnings and
/// `unsquashfs` summary lines, and dropping the image path before any cause if
/// the combined message would exceed 300 characters.
fn extract_error(header: &str, following: &[&str]) -> String {
    let is_top_log = |line: &str| {
        line.split_once(':').is_some_and(|(level, _)| {
            matches!(
                level.trim_end(),
                "FATAL" | "ERROR" | "INFO" | "VERBOSE" | "DEBUG"
            )
        })
    };
    let is_noise = |line: &str| {
        line.starts_with("WARNING:")
            || line.starts_with("Parallel unsquashfs:")
            || line.starts_with(": exit status")
            || line
                .split_whitespace()
                .next()
                .is_some_and(|first| first.bytes().all(|b| b.is_ascii_digit()))
                && line.split_whitespace().nth(1) == Some("inodes")
    };
    const MARKER: &str = "extract command failed:";
    let end = header
        .find(MARKER)
        .map_or(header.len(), |i| i + MARKER.len());
    let (prefix, first_after) = header.split_at(end);
    let first = first_after.trim();
    let mut causes: Vec<&str> = Vec::new();
    if !first.is_empty() && !is_noise(first) {
        causes.push(first);
    }
    causes.extend(
        following
            .iter()
            .copied()
            .take_while(|line| !is_top_log(line))
            .filter(|line| !is_noise(line)),
    );
    if causes.is_empty() {
        return header.to_string();
    }
    let cause = causes.join("; ");
    let combined = format!("{prefix} {cause}");
    if combined.chars().count() <= 300 {
        return combined;
    }
    let short = format!("root filesystem extraction failed: {cause}");
    if short.chars().count() <= 300 {
        short
    } else {
        cause
    }
}

/// Docker's error when it rejected a `--gpus` request: it knows no GPU driver
/// or device, or the NVIDIA toolkit failed before the program started. Any
/// other error says nothing about the GPU.
pub fn docker_gpu_error(output: &str) -> Option<String> {
    const SIGNS: [&str; 6] = [
        "could not select device driver",
        "gpu vendor",
        "nvidia-container",
        "nvidia container runtime hook",
        "nvidia.com/gpu",
        "cdi device",
    ];
    let signed = |text: &&str| {
        let text = text.to_ascii_lowercase();
        SIGNS.iter().any(|sign| text.contains(sign))
    };
    let line = output.lines().find(signed)?;
    // Docker puts what the toolkit printed at the end of a long line.
    let printed = line.rsplit("stderr: ").next().filter(signed);
    Some(said(printed.unwrap_or(line)))
}

/// Whether `docker info` succeeds.
pub async fn docker_info() -> Probe {
    probe("docker", &["info"], Duration::from_secs(20)).await
}

/// Whether `docker info` lists an `nvidia` runtime or an NVIDIA CDI device,
/// which shows that it was set up for GPUs, not that they work.
pub fn docker_lists_nvidia(info_output: &str) -> bool {
    info_output.lines().map(str::trim_start).any(|line| {
        (line.starts_with("Runtimes:") && line.contains("nvidia"))
            || (line.starts_with("cdi:") && line.contains("nvidia.com/gpu"))
    })
}

/// Whether `docker info` comes from a daemon on the host called `hostname`.
fn docker_runs_on(info_output: &str, hostname: &str) -> bool {
    info_output
        .lines()
        .any(|line| line.trim().strip_prefix("Name: ") == Some(hostname))
}

/// Whether a docker image is present locally.
pub async fn docker_image_present(image: &str) -> bool {
    probe(
        "docker",
        &["image", "inspect", image],
        Duration::from_secs(20),
    )
    .await
    .ok
}

/// Auto-detects a runner in the order docker, apptainer, native.
pub async fn auto_detect() -> Option<RunnerKind> {
    if which("docker").is_some() && docker_info().await.ok {
        return Some(RunnerKind::Docker);
    }
    if which("apptainer").is_some() {
        return Some(RunnerKind::Apptainer);
    }
    if which("nesvor").is_some() {
        return Some(RunnerKind::Native);
    }
    None
}

/// Whether the apptainer image exists.
pub fn simg_present(path: &Path) -> bool {
    path.is_file()
}

/// Local IPv4 addresses of this host, loopback first.
pub fn local_ipv4_addresses() -> Vec<std::net::Ipv4Addr> {
    let mut addresses = vec![std::net::Ipv4Addr::LOCALHOST];
    if let Ok(interfaces) = if_addrs::get_if_addrs() {
        for interface in interfaces {
            if let std::net::IpAddr::V4(ip) = interface.ip() {
                if !ip.is_loopback() && !addresses.contains(&ip) {
                    addresses.push(ip);
                }
            }
        }
    }
    addresses
}

/// The host name reported by the operating system (environment variables are
/// used only as a last resort).
pub fn hostname() -> Option<String> {
    for path in ["/proc/sys/kernel/hostname", "/etc/hostname"] {
        if let Ok(name) = std::fs::read_to_string(path) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    if let Ok(output) = std::process::Command::new("hostname")
        .stdin(Stdio::null())
        .output()
    {
        if output.status.success() {
            let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    for var in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(name) = std::env::var(var) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nvidia_runtime_detection() {
        assert!(docker_lists_nvidia(
            " Runtimes: io.containerd.runc.v2 nvidia runc\n"
        ));
        assert!(docker_lists_nvidia(
            " Discovered Devices:\n  cdi: nvidia.com/gpu=all\n Runtimes: runc\n"
        ));
        assert!(!docker_lists_nvidia(
            " CDI spec directories:\n  /etc/cdi\n Runtimes: io.containerd.runc.v2 runc\n"
        ));
    }

    #[test]
    fn only_a_daemon_with_this_host_name_runs_here() {
        let info = " Runtimes: runc\n Name: lab-1\n ID: 7f\n";
        assert!(docker_runs_on(info, "lab-1"));
        assert!(!docker_runs_on(info, "lab"));
        assert!(!docker_runs_on(" Name: docker-desktop\n", "lab-1"));
    }

    /// Errors of `docker run --gpus all`, copied from Docker and the toolkit.
    #[test]
    fn docker_errors_about_the_gpu_are_told_from_others() {
        for (output, error) in [
            (
                "docker: Error response from daemon: could not select device driver \"\" with capabilities: [[gpu]].\n",
                "could not select device driver \"\" with capabilities: [[gpu]]",
            ),
            (
                "docker: Error response from daemon: failed to discover GPU vendor from CDI: no known GPU vendor found\n\nRun 'docker run --help' for more information\n",
                "failed to discover GPU vendor from CDI: no known GPU vendor found",
            ),
            (
                "docker: Error response from daemon: failed to create shim task: OCI runtime create failed: error running prestart hook #0: exit status 1, stdout: , stderr: Auto-detected mode as 'legacy'\nnvidia-container-cli: initialization error: nvml error: driver not loaded: unknown.\n",
                "nvidia-container-cli: initialization error: nvml error: driver not loaded",
            ),
            (
                "docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error running prestart hook #0: exit status 1, stdout: , stderr: Using requested mode 'cdi'\ninvoking the NVIDIA Container Runtime Hook directly (e.g. specifying the docker --gpus flag) is not supported. Please use the NVIDIA Container Runtime (e.g. specify the --runtime=nvidia flag) instead.: unknown.\n\nRun 'docker run --help' for more information\n",
                "invoking the NVIDIA Container Runtime Hook directly (e.g. specifying the docker --gpus flag) is not supported. Please use the NVIDIA Container Runtime (e.g. specify the --runtime=nvidia flag) instead",
            ),
            // On one line, the part that explains would be cut off.
            (
                "docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error running prestart hook #0: exit status 1, stdout: , stderr: nvidia-container-cli: requirement error: unsatisfied condition: cuda>=11.7, please update your driver to a newer version: unknown.",
                "nvidia-container-cli: requirement error: unsatisfied condition: cuda>=11.7, please update your driver to a newer version",
            ),
        ] {
            assert_eq!(docker_gpu_error(output).as_deref(), Some(error));
        }
        for output in [
            "docker: Error response from daemon: OCI runtime create failed: exec: \"nvidia-smi\": executable file not found in $PATH: unknown.\n",
            "docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n",
            "docker: Error response from daemon: No such image: lab/nesvor-gpu:1\n",
            "docker timed out after 60s",
        ] {
            assert_eq!(docker_gpu_error(output), None, "{output}");
        }
    }

    #[test]
    fn nvidia_smi_rules_a_gpu_out_only_when_it_says_so() {
        let state = |code: Option<i32>, output: &str| {
            listed(&Probe {
                ok: code == Some(0),
                code,
                output: output.to_string(),
            })
        };
        let works = state(Some(0), "NVIDIA RTX A6000\nNVIDIA RTX A6000");
        assert_eq!(works.state, GpuState::Works);
        assert_eq!(works.name.as_deref(), Some("NVIDIA RTX A6000"));
        for (code, output) in [
            (0, "No devices were found"),
            (6, "No devices were found"),
            (
                9,
                "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.",
            ),
        ] {
            let gpu = state(Some(code), output);
            assert!(matches!(gpu.state, GpuState::Missing(_)), "{gpu:?}");
        }
        for (code, output) in [
            (Some(0), ""),
            (Some(6), "a query failed"),
            (Some(14), "NVIDIA RTX A6000\nWARNING: infoROM is corrupted at gpu 0000:3B:00.0"),
            (Some(127), "docker: Error response from daemon: exec: \"nvidia-smi\": executable file not found in $PATH"),
            (None, "nvidia-smi timed out after 10s"),
        ] {
            let gpu = state(code, output);
            assert!(matches!(gpu.state, GpuState::Unknown(_)), "{gpu:?}");
        }
    }

    #[test]
    fn said_keeps_the_cause_after_a_separate_extraction_header() {
        let output = "FATAL: while extracting /images/scan: final.simg:\n\
                      extract command failed: permission denied\nINFO: Cleaning up image...";
        assert_eq!(
            said(output),
            "while extracting /images/scan: final.simg: extract command failed: permission denied"
        );
    }

    #[test]
    fn said_handles_multiline_extract_fatal_and_keeps_other_programs_single_line() {
        let v134 = "\
INFO:    Converting SIF file to temporary sandbox...\n\
FATAL:   while extracting /images/nesvor.simg: root filesystem extraction failed: extract command failed: WARNING: passwd file doesn't exist in container, not updating\n\
Write on output file failed because No space left on device\n\
FATAL ERROR: writer: failed to write file /image/root/usr/lib/libtorch.so\n\
Parallel unsquashfs: Using 16 processors\n\
446 inodes (154 blocks) to write\n\
: exit status 1\n";
        let msg = said(v134);
        assert!(
            msg.contains("Write on output file failed because No space left on device"),
            "{msg}"
        );
        assert!(!msg.contains("passwd file doesn't exist"), "{msg}");

        // Even with a very long image path, the real cause stays visible — both
        // after an inner WARNING and directly after `extract command failed:` with no warning.
        let long_v161 = format!(
            "FATAL:   while extracting /{}/img.sif: root filesystem extraction failed: extract command failed: WARNING: Skipping mount /etc/hosts\n\
Write on output file failed because No space left on device\n: exit status 1\n",
            "a".repeat(260)
        );
        assert!(said(&long_v161).contains("No space left on device"));
        let long_no_warn = format!(
            "FATAL:   while extracting /{}/img.sif: root filesystem extraction failed: extract command failed: Write on output file failed because No space left on device\n\
FATAL ERROR: writer: failed to write file /image/root/usr/lib/libtorch.so\n: exit status 1\n",
            "a".repeat(260)
        );
        let no_warn_msg = said(&long_no_warn);
        assert!(
            no_warn_msg.contains("Write on output file failed because No space left on device"),
            "{no_warn_msg}"
        );

        // Non-extraction errors stay single-line (Docker, nvidia-smi, single-line Apptainer).
        assert_eq!(
            said("ERROR: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\nerrors pretty printing info\n"),
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
        );
        assert_eq!(
            said(&format!("ERROR: driver mismatch\n{}\n", "x".repeat(400))),
            "driver mismatch"
        );
        assert_eq!(
            said("FATAL:   container creation failed: operation not permitted\nINFO:    Cleaning up image...\n"),
            "container creation failed: operation not permitted"
        );
        assert_eq!(
            said("docker: Error response from daemon: No such image: lab/nesvor:1.\nFATAL: ignored\n"),
            "No such image: lab/nesvor:1"
        );
    }

    #[test]
    fn said_preserves_actionable_cause_in_long_docker_extraction_errors() {
        let long_path = format!(
            "/var/lib/docker/overlay2/{}/diff/opt/histo2mri/venv/lib/python3.11/site-packages/nvidia/cudnn/lib/libcudnn_engines_runtime_compiled.so.9",
            "a".repeat(220)
        );
        let docker_enospc = format!(
            "docker: Error response from daemon: failed to register layer: Error processing tar file(exit status 1): write {long_path}: no space left on device.\nSee 'docker run --help'.\n"
        );
        let msg = said(&docker_enospc);
        assert!(msg.chars().count() <= 300, "{msg}");
        assert!(
            msg.contains("no space left on device"),
            "lost ENOSPC cause: {msg}"
        );
        assert!(
            msg.contains("failed to register layer"),
            "lost operation context: {msg}"
        );

        // Actionable ENOSPC buried in the middle of a >600-char line also survives.
        let middle_enospc = format!(
            "docker: Error response from daemon: failed to extract {}: write /img/libtorch.so: no space left on device: while rolling back {}\n",
            "x".repeat(240),
            "y".repeat(260)
        );
        let middle_msg = said(&middle_enospc);
        assert!(middle_msg.chars().count() <= 300, "{middle_msg}");
        assert!(
            middle_msg.contains("no space left on device"),
            "lost middle ENOSPC cause: {middle_msg}"
        );

        // Other long Docker tail causes (e.g. read-only file system) also survive.
        let rofs = format!(
            "docker: Error response from daemon: failed to register layer: write {}: read-only file system.\n",
            "z".repeat(320)
        );
        let rofs_msg = said(&rofs);
        assert!(rofs_msg.chars().count() <= 300, "{rofs_msg}");
        assert!(
            rofs_msg.contains("read-only file system"),
            "lost tail cause: {rofs_msg}"
        );
    }

    #[test]
    fn parse_torch_cuda_requires_affirmative_proof_and_classifies_failures() {
        let ok = |output: &str| {
            parse_torch_cuda(
                &Probe {
                    ok: true,
                    code: Some(0),
                    output: output.to_string(),
                },
                Some("12.0"),
                None,
            )
        };

        let works = ok("NEURODESK_TORCH_CUDA=available\nNEURODESK_TORCH_DEVICE=NVIDIA RTX 5090");
        assert_eq!(works.state, GpuState::Works);
        assert_eq!(works.name.as_deref(), Some("NVIDIA RTX 5090"));

        let works_unnamed = ok("NEURODESK_TORCH_CUDA=available");
        assert_eq!(works_unnamed.state, GpuState::Works);
        assert_eq!(works_unnamed.name, None);

        // Driver 520 with CDI ignoring NVIDIA_REQUIRE_CUDA: PyTorch returns False + driver-too-old error.
        let old = ok(
            "NEURODESK_TORCH_CUDA=unavailable\n\
             NEURODESK_TORCH_VERSION_CUDA=12.9\n\
             NEURODESK_TORCH_ERROR=The NVIDIA driver on your system is too old (found version 11080). \
             Please update your GPU driver by downloading and installing a new version from the URL: \
             http://www.nvidia.com/Download/index.aspx Alternatively, go to: https://pytorch.org",
        );
        let GpuState::Refused(ref old_msg) = old.state else {
            panic!("expected Refused, got {old:?}");
        };
        assert!(crate::gpu::old_driver(old_msg), "{old_msg}");
        assert!(old_msg.contains("11080"), "{old_msg}");
        assert!(old_msg.contains("cuda>=12.0"), "{old_msg}");

        // CUDA error 35 wording also classifies as old_driver.
        let insufficient = ok("NEURODESK_TORCH_CUDA=unavailable\n\
             NEURODESK_TORCH_ERROR=CUDA driver version is insufficient for CUDA runtime version");
        let GpuState::Refused(ref insuf_msg) = insufficient.state else {
            panic!("expected Refused, got {insufficient:?}");
        };
        assert!(crate::gpu::old_driver(insuf_msg), "{insuf_msg}");

        // Pre-Turing GPU (e.g. V100): is_available() is True, kernel fails with no kernel image.
        let no_kernel = ok(
            "NEURODESK_TORCH_CUDA=unavailable\n\
             NEURODESK_TORCH_DEVICE=Tesla V100-SXM2-32GB\n\
             NEURODESK_TORCH_VERSION_CUDA=12.9\n\
             NEURODESK_TORCH_ERROR=CUDA error: no kernel image is available for execution on the device \
             CUDA kernel errors might be asynchronously reported at some other API call",
        );
        let GpuState::Refused(ref nk_msg) = no_kernel.state else {
            panic!("expected Refused, got {no_kernel:?}");
        };
        assert!(!crate::gpu::old_driver(nk_msg), "{nk_msg}");
        assert!(crate::gpu::unsupported_gpu(nk_msg), "{nk_msg}");
        assert!(nk_msg.contains("Tesla V100-SXM2-32GB"), "{nk_msg}");
        assert!(
            nk_msg.contains("too old for the PyTorch in the image"),
            "{nk_msg}"
        );
        assert!(!nk_msg.contains("is_available() is False"), "{nk_msg}");
        assert!(!nk_msg.contains("asynchronously reported"), "{nk_msg}");
        assert_eq!(no_kernel.name.as_deref(), Some("Tesla V100-SXM2-32GB"));

        // Fallback host device name is used when the container could not report one.
        let no_kernel_fallback = parse_torch_cuda(
            &Probe {
                ok: true,
                code: Some(0),
                output: "NEURODESK_TORCH_CUDA=unavailable\n\
                         NEURODESK_TORCH_ERROR=CUDA error: no kernel image is available for execution on the device"
                    .to_string(),
            },
            Some("12.0"),
            Some("Tesla P100"),
        );
        let GpuState::Refused(ref fb_msg) = no_kernel_fallback.state else {
            panic!("expected Refused, got {no_kernel_fallback:?}");
        };
        assert!(fb_msg.contains("Tesla P100"), "{fb_msg}");

        // Confirmed False without a driver-too-old error still refuses GPU for this image.
        let generic_false = ok("NEURODESK_TORCH_CUDA=unavailable");
        let GpuState::Refused(ref gen_msg) = generic_false.state else {
            panic!("expected Refused, got {generic_false:?}");
        };
        assert!(!crate::gpu::old_driver(gen_msg), "{gen_msg}");
        assert!(
            gen_msg.contains("torch.cuda.is_available() is False"),
            "{gen_msg}"
        );
        assert!(gen_msg.contains("cuda>=12.0"), "{gen_msg}");

        // Exit 0 without affirmative marker is Unknown (not Works and not Refused).
        for unconfirmed in ["", "True", "ok"] {
            let result = ok(unconfirmed);
            assert!(
                matches!(result.state, GpuState::Unknown(_)),
                "{unconfirmed:?} -> {result:?}"
            );
        }

        // Non-zero exit (missing python, ImportError, OOM, crash) is Unknown so it is retried.
        for err in [
            "ModuleNotFoundError: No module named 'torch'",
            "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 MiB.",
        ] {
            let failed = parse_torch_cuda(
                &Probe {
                    ok: false,
                    code: Some(1),
                    output: err.to_string(),
                },
                Some("12.0"),
                None,
            );
            assert!(matches!(failed.state, GpuState::Unknown(_)), "{failed:?}");
        }
    }
}
