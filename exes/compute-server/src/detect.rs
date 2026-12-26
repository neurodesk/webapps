//! Detection of runners, GPUs and images on the host.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tokio::process::Command;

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

/// What `nvidia-smi` is asked: one GPU name per line.
const LIST_GPUS: [&str; 2] = ["--query-gpu=name", "--format=csv,noheader"];

/// What an NVIDIA driver leaves on a host whose `nvidia-smi` is not on `PATH`.
const NVIDIA_TRACES: [&str; 3] = [
    "/proc/driver/nvidia/version",
    "/dev/nvidiactl",
    "/usr/lib/wsl/lib/nvidia-smi",
];

/// How long removing a test container may take, on top of the check's limit.
const REMOVAL: Duration = Duration::from_secs(5);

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
    match runner {
        RunnerKind::Docker => docker_gpu(image, min_cuda, limit, container).await,
        RunnerKind::Apptainer | RunnerKind::Native => host_gpu().await,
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
async fn docker_gpu(image: &str, min_cuda: Option<&str>, limit: Duration, name: &str) -> GpuInfo {
    let start = Instant::now();
    let left = || limit.saturating_sub(start.elapsed());
    let (host, info) = tokio::join!(host_gpu(), probe("docker", &["info"], left()));
    let unknown = |reason: String| GpuInfo {
        state: GpuState::Unknown(reason),
        name: host.name.clone(),
    };
    if !info.ok {
        return unknown(format!("Docker does not answer: {}", said(&info.output)));
    }
    let here = hostname().is_some_and(|name| docker_runs_on(&info.output, &name));
    if here && matches!(host.state, GpuState::Missing(_)) && !docker_lists_nvidia(&info.output) {
        return host;
    }
    let present = probe("docker", &["image", "inspect", image], left()).await;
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
    args.extend(["--entrypoint", "nvidia-smi", image]);
    args.extend(LIST_GPUS);
    let container = probe("docker", &args, left()).await;
    // The limit stops only the client. If the container cannot be removed now,
    // its name keeps the next check from starting another, which tries again.
    if container.code.is_none() || container.output.contains(name) {
        probe("docker", &["rm", "--force", name], REMOVAL).await;
    }
    let refusal = docker_gpu_error(&container.output).filter(|_| !container.ok);
    let found = match refusal {
        Some(error) => GpuInfo {
            state: GpuState::Refused(error),
            name: None,
        },
        None => listed(&container),
    };
    GpuInfo {
        name: found.name.or(host.name),
        ..found
    }
}

/// The GPU that `nvidia-smi` lists on this host.
pub async fn host_gpu() -> GpuInfo {
    if which("nvidia-smi").is_some() {
        return listed(&probe("nvidia-smi", &LIST_GPUS, Duration::from_secs(10)).await);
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
/// are (including the cause lines of a multi-line Apptainer `FATAL:` message),
/// or else the last line.
pub fn said(output: &str) -> String {
    let all: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if let Some(line) = all.iter().find_map(|line| line.strip_prefix("docker: ")) {
        return finish_said(line);
    }
    if let Some((index, header)) = all.iter().enumerate().rev().find_map(|(index, line)| {
        let (level, error) = line.split_once(':')?;
        let marked = matches!(level.trim_end(), "FATAL" | "ERROR") && !error.is_empty();
        marked.then(|| (index, error.trim_start()))
    }) {
        return finish_said(&apptainer_error(header, &all[index + 1..]));
    }
    finish_said(all.last().copied().unwrap_or("no output"))
}

fn finish_said(line: &str) -> String {
    let line = line
        .strip_prefix("Error response from daemon: ")
        .unwrap_or(line);
    let line = line.strip_suffix(": unknown.").unwrap_or(line);
    let short: String = line.chars().take(300).collect();
    short.trim_end_matches('.').to_string()
}

/// Whether `line` starts a new top-level Apptainer log message (not an inner
/// `WARNING:` or `unsquashfs`'s `FATAL ERROR:` inside a multi-line `FATAL:`).
fn is_top_log_prefix(line: &str) -> bool {
    let Some((level, _)) = line.split_once(':') else {
        return false;
    };
    matches!(
        level.trim_end(),
        "FATAL" | "ERROR" | "INFO" | "VERBOSE" | "DEBUG"
    )
}

/// Noise emitted by Apptainer's wrapped `unsquashfs` container before or after
/// the actual failure line.
fn is_extract_noise(line: &str) -> bool {
    if line.starts_with("WARNING:")
        || line.starts_with("Parallel unsquashfs:")
        || line.starts_with(": exit status")
    {
        return true;
    }
    // `446 inodes (154 blocks) to write`
    let mut parts = line.split_whitespace();
    parts
        .next()
        .is_some_and(|first| first.bytes().all(|b| b.is_ascii_digit()))
        && parts.next() == Some("inodes")
}

/// Combines a `FATAL:` / `ERROR:` line with the cause lines that follow it
/// when an Apptainer error spans several lines (notably `extract command
/// failed:`, where inner container warnings appear on the first line and the
/// `unsquashfs` error appears below).
fn apptainer_error(header: &str, following: &[&str]) -> String {
    let continuation: Vec<&str> = following
        .iter()
        .copied()
        .take_while(|line| !is_top_log_prefix(line))
        .collect();
    if continuation.is_empty() {
        return header.to_string();
    }
    let causes: Vec<&str> = continuation
        .iter()
        .copied()
        .filter(|line| !is_extract_noise(line))
        .collect();
    if causes.is_empty() {
        return header.to_string();
    }
    // Drop a misleading inner `WARNING: ...` glued onto `extract command failed:`.
    let prefix = match header.find(": WARNING:") {
        Some(pos) => &header[..pos],
        None => header,
    }
    .trim_end_matches([':', ' ']);
    let cause = causes.join("; ");
    let combined = format!("{prefix}: {cause}");
    if combined.chars().count() <= 300 {
        return combined;
    }
    // Keep the cause visible even when a long image path would otherwise push
    // it past the 300-character cap.
    let short_prefix = prefix
        .find("root filesystem extraction failed")
        .or_else(|| prefix.find("extract command failed"))
        .map(|pos| &prefix[pos..])
        .unwrap_or(prefix);
    let compact = format!("{short_prefix}: {cause}");
    if compact.chars().count() <= 300 {
        compact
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
    fn said_surfaces_cause_of_multiline_apptainer_fatal_without_changing_docker() {
        // Real Apptainer 1.3.4 / 1.6.1 multi-line extraction failure on full disk.
        let v134 = "\
INFO:    squashfuse not found, will not be able to mount SIF or other squashfs files\n\
INFO:    Converting SIF file to temporary sandbox...\n\
FATAL:   while extracting /images/nesvor.simg: root filesystem extraction failed: extract command failed: WARNING: passwd file doesn't exist in container, not updating\n\
Write on output file failed because No space left on device\n\
FATAL ERROR: writer: failed to write file /image/root/usr/lib/libtorch.so\n\
Parallel unsquashfs: Using 16 processors\n\
12345 inodes (6789 blocks) to write\n\
: exit status 1\n";
        let msg = said(v134);
        assert!(
            msg.contains("Write on output file failed because No space left on device"),
            "{msg}"
        );
        assert!(!msg.contains("passwd file doesn't exist"), "{msg}");

        // Even with a very long image path, the real cause stays visible.
        let long_path = format!("/{}/nesvor.simg", "a".repeat(260));
        let long_v161 = format!(
            "INFO:    Converting SIF file to temporary sandbox...\n\
FATAL:   while extracting {long_path}: root filesystem extraction failed: extract command failed: WARNING: Skipping mount /etc/hosts [binds]: /etc/hosts doesn't exist in container\n\
WARNING: Skipping mount /etc/localtime [binds]: /etc/localtime doesn't exist in container\n\
Write on output file failed because No space left on device\n\
FATAL ERROR: writer: failed to write file /image/root/usr/lib/libcrypto.so.3\n\
Parallel unsquashfs: Using 48 processors\n\
446 inodes (154 blocks) to write\n\
: exit status 1\n"
        );
        let long_msg = said(&long_v161);
        assert!(
            long_msg.contains("Write on output file failed because No space left on device"),
            "{long_msg}"
        );
        assert!(!long_msg.contains("Skipping mount"), "{long_msg}");

        // Single-line Apptainer FATAL followed by INFO cleanup stays unchanged.
        let refused = "\
INFO:    Converting SIF file to temporary sandbox...\n\
FATAL:   container creation failed: mount proc->/proc error: operation not permitted\n\
INFO:    Cleaning up image...\n";
        assert_eq!(
            said(refused),
            "container creation failed: mount proc->/proc error: operation not permitted"
        );

        // Docker error line stays unchanged.
        let docker =
            "docker: Error response from daemon: No such image: lab/nesvor:1.\nFATAL: ignored\n";
        assert_eq!(said(docker), "No such image: lab/nesvor:1");
    }
}
