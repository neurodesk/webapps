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
    match runner {
        RunnerKind::Docker => docker_gpu(image, min_cuda, limit).await,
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
async fn docker_gpu(image: &str, min_cuda: Option<&str>, limit: Duration) -> GpuInfo {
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
    let name = test_container();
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
/// are, or else the last line.
pub fn said(output: &str) -> String {
    let lines = || {
        output
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
    };
    let line = lines()
        .find_map(|line| line.strip_prefix("docker: "))
        .or_else(|| {
            lines().rev().find_map(|line| {
                let (level, error) = line.split_once(':')?;
                let marked = matches!(level.trim_end(), "FATAL" | "ERROR") && !error.is_empty();
                marked.then(|| error.trim_start())
            })
        })
        .or_else(|| lines().next_back())
        .unwrap_or("no output");
    let line = line
        .strip_prefix("Error response from daemon: ")
        .unwrap_or(line);
    let line = line.strip_suffix(": unknown.").unwrap_or(line);
    let short: String = line.chars().take(300).collect();
    short.trim_end_matches('.').to_string()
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

/// The host name, when the OS reports one.
pub fn hostname() -> Option<String> {
    if let Ok(name) = std::env::var("HOSTNAME") {
        if !name.is_empty() {
            return Some(name);
        }
    }
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        if !name.is_empty() {
            return Some(name);
        }
    }
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
}

/// Host names this computer is known by on its local network: its configured
/// host name(s), their short first label, `<short>.local`, and `<short>` with
/// local domains from `/etc/resolv.conf`, `/etc/hosts`, kernel domainname, or
/// `USERDNSDOMAIN`.
pub fn local_hostnames() -> Vec<String> {
    let mut raw = Vec::new();
    for var in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(name) = std::env::var(var) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                raw.push(trimmed.to_string());
            }
        }
    }
    for path in ["/proc/sys/kernel/hostname", "/etc/hostname"] {
        if let Ok(text) = std::fs::read_to_string(path) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                raw.push(trimmed.to_string());
            }
        }
    }
    if raw.is_empty() {
        static OS_HOSTNAME: OnceLock<Option<String>> = OnceLock::new();
        if let Some(name) = OS_HOSTNAME.get_or_init(|| {
            std::process::Command::new("hostname")
                .stdin(Stdio::null())
                .output()
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
                .filter(|name| !name.is_empty())
        }) {
            raw.push(name.clone());
        }
    }

    let mut domains = Vec::new();
    if let Ok(resolv) = std::fs::read_to_string("/etc/resolv.conf") {
        domains.extend(parse_resolv_conf_domains(&resolv));
    }
    if let Ok(domain) = std::fs::read_to_string("/proc/sys/kernel/domainname") {
        let trimmed = domain.trim();
        if !trimmed.is_empty() && trimmed != "(none)" {
            domains.push(trimmed.to_string());
        }
    }
    if let Ok(domain) = std::env::var("USERDNSDOMAIN") {
        let trimmed = domain.trim();
        if !trimmed.is_empty() {
            domains.push(trimmed.to_string());
        }
    }

    let hosts_file = std::fs::read_to_string("/etc/hosts").ok();
    derive_local_hostnames(&raw, &domains, hosts_file.as_deref())
}

/// Domains declared by `domain` and `search` directives in `resolv.conf`.
pub(crate) fn parse_resolv_conf_domains(text: &str) -> Vec<String> {
    let mut domains = Vec::new();
    for line in text.lines() {
        let line = line.split(['#', ';']).next().unwrap_or("").trim();
        let mut parts = line.split_whitespace();
        let Some(directive) = parts.next() else {
            continue;
        };
        if directive.eq_ignore_ascii_case("domain") {
            if let Some(domain) = parts.next() {
                let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
                if !normalized.is_empty() {
                    domains.push(normalized);
                }
            }
        } else if directive.eq_ignore_ascii_case("search") {
            for domain in parts {
                let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
                if !normalized.is_empty() {
                    domains.push(normalized);
                }
            }
        }
    }
    domains
}

/// Qualified host names from `/etc/hosts` belonging to `short`: lines that
/// list `short` itself (or `127.0.1.1`) and name `<short>.<domain>`.
pub(crate) fn parse_hosts_aliases(text: &str, short: &str) -> Vec<String> {
    let prefix = format!("{short}.");
    let mut aliases = Vec::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("").trim();
        let mut parts = line.split_whitespace();
        let Some(ip) = parts.next() else {
            continue;
        };
        let names: Vec<String> = parts
            .map(|token| {
                let lower = token.to_ascii_lowercase();
                lower.strip_suffix('.').unwrap_or(&lower).to_string()
            })
            .filter(|name| !name.is_empty())
            .collect();
        let owns_line = ip == "127.0.1.1" || names.iter().any(|name| name == short);
        if !owns_line {
            continue;
        }
        for name in names {
            if name.starts_with(&prefix) {
                aliases.push(name);
            }
        }
    }
    aliases
}

/// Builds the deduplicated list of local host names from raw OS hostnames,
/// search domains, and `/etc/hosts` contents.
pub(crate) fn derive_local_hostnames(
    raw_hostnames: &[String],
    domains: &[String],
    hosts_file: Option<&str>,
) -> Vec<String> {
    let mut names = std::collections::BTreeSet::new();
    for raw in raw_hostnames {
        let lower = raw.trim().to_ascii_lowercase();
        let full = lower.strip_suffix('.').unwrap_or(&lower);
        if full.is_empty() {
            continue;
        }
        names.insert(full.to_string());
        let Some(short) = full.split('.').next().filter(|label| !label.is_empty()) else {
            continue;
        };
        names.insert(short.to_string());
        names.insert(format!("{short}.local"));
        for domain in domains {
            let lower = domain.trim().to_ascii_lowercase();
            let domain = lower.strip_suffix('.').unwrap_or(&lower);
            if !domain.is_empty() {
                names.insert(format!("{short}.{domain}"));
            }
        }
        if let Some(hosts) = hosts_file {
            for alias in parse_hosts_aliases(hosts, short) {
                names.insert(alias);
            }
        }
    }
    names.into_iter().collect()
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
    fn derives_local_hostnames_from_os_domains_and_hosts() {
        let resolv = "\
# local resolver
nameserver 127.0.0.53
domain Lab.Example.
search tail1234.ts.net corp.internal ; trailing comment
";
        assert_eq!(
            parse_resolv_conf_domains(resolv),
            vec!["lab.example", "tail1234.ts.net", "corp.internal"]
        );

        let hosts = "\
127.0.0.1 localhost unrelated.example
127.0.1.1 GPU-BOX.dept.edu. gpu-box
192.168.1.10 gpu-box.lan gpu-box other.example
";
        assert_eq!(
            parse_hosts_aliases(hosts, "gpu-box"),
            vec!["gpu-box.dept.edu", "gpu-box.lan"]
        );

        let derived = derive_local_hostnames(
            &["GPU-BOX.campus.edu.".to_string()],
            &parse_resolv_conf_domains(resolv),
            Some(hosts),
        );
        for expected in [
            "gpu-box",
            "gpu-box.local",
            "gpu-box.campus.edu",
            "gpu-box.lab.example",
            "gpu-box.tail1234.ts.net",
            "gpu-box.corp.internal",
            "gpu-box.dept.edu",
            "gpu-box.lan",
        ] {
            assert!(derived.contains(&expected.to_string()), "{derived:?}");
        }
        assert!(!derived.contains(&"unrelated.example".to_string()));
        assert!(!derived.contains(&"other.example".to_string()));
    }
}
