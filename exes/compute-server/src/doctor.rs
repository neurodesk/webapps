//! What `neurodesk-compute doctor` says about each tool: whether this host can
//! run its jobs and, if not, what to do.

use std::fmt;

use crate::config::{RunnerKind, ServeConfig};
use crate::tools::{self, Layout, Tool};
use crate::NESVOR_SIMG_URL;

/// What the host checks found out about the selected runner.
#[derive(Debug, Clone, Default)]
pub struct Host {
    /// Why the selected runner cannot start any job.
    pub runner_problem: Option<String>,
    /// Docker can pass the NVIDIA GPU to a container.
    pub docker_gpu: bool,
}

/// One tool's line in the report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Readiness {
    /// Tool identifier.
    pub id: &'static str,
    /// The tool's name.
    pub label: &'static str,
    /// Whether jobs of this tool can start.
    pub ready: bool,
    /// How a ready tool runs, or what is missing.
    pub notes: Vec<String>,
    /// Commands or steps that fix what is missing.
    pub fixes: Vec<String>,
}

impl fmt::Display for Readiness {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (mark, state) = if self.ready {
            ("ok", "ready")
        } else {
            ("--", "not ready")
        };
        write!(
            f,
            "[{mark}] {} ({}): {state}; {}",
            self.label,
            self.id,
            self.notes.join("; ")
        )?;
        for fix in &self.fixes {
            write!(f, "\n     fix: {fix}")?;
        }
        Ok(())
    }
}

/// The image a tool's jobs run in, when the runner uses one.
pub fn image<'a>(config: &'a ServeConfig, tool: &dyn Tool) -> Option<&'a str> {
    match config.runner {
        RunnerKind::Docker => Some(tool.pinned_image().unwrap_or(&config.image)),
        RunnerKind::Apptainer => Some(&config.image),
        RunnerKind::Native | RunnerKind::Simulate | RunnerKind::Slurm => None,
    }
}

/// The command that fetches `image` for the configured runner.
pub fn pull_command(config: &ServeConfig, image: &str) -> Option<Vec<String>> {
    let words: &[&str] = match config.runner {
        RunnerKind::Docker => &["docker", "pull", image],
        RunnerKind::Apptainer => &["apptainer", "pull", image, NESVOR_SIMG_URL],
        RunnerKind::Native | RunnerKind::Simulate | RunnerKind::Slurm => return None,
    };
    Some(words.iter().map(|word| word.to_string()).collect())
}

/// Whether this host can run `tool`. `image_present` says whether [`image`] is
/// on the host; it is ignored for runners without one.
pub fn readiness(
    config: &ServeConfig,
    host: &Host,
    tool: &dyn Tool,
    offered: bool,
    image_present: bool,
) -> Readiness {
    let mut notes = Vec::new();
    let mut fixes = Vec::new();
    let mut ready = true;
    let mut problem = |note: String, fix: String| {
        ready = false;
        notes.push(note);
        fixes.push(fix);
    };
    if !offered {
        let (note, fix) = match tool.layout() {
            Layout::Project(_) => (
                "runs on a Slurm cluster in single-owner mode",
                "run neurodesk-compute cryo-em on the cluster's login host",
            ),
            Layout::Files(_) if config.runner == RunnerKind::Slurm => {
                ("not offered with --runner slurm", "use --runner docker")
            }
            Layout::Files(_) => ("runs only with Docker", "use --runner docker"),
        };
        problem(note.into(), fix.into());
    } else if let Some(runner_problem) = &host.runner_problem {
        problem(
            runner_problem.clone(),
            "see the host checks above".to_string(),
        );
    } else {
        if let Some(image) = image(config, tool) {
            if !image_present {
                let command = pull_command(config, image).unwrap_or_default();
                problem(format!("image {image} is missing"), command.join(" "));
            }
        }
        if let Some(message) = tools::missing_gpu(config, tool) {
            problem(
                "no NVIDIA GPU detected".to_string(),
                message
                    .split_once(". ")
                    .map_or(message.clone(), |(_, advice)| advice.to_string()),
            );
        } else if uses_gpu(config, tool) && config.runner == RunnerKind::Docker && !host.docker_gpu
        {
            problem(
                "Docker cannot pass the GPU to containers".to_string(),
                "install the NVIDIA Container Toolkit and restart Docker, or start the server with --cpu"
                    .to_string(),
            );
        }
    }
    if ready {
        notes.push(how(config, tool));
    }
    Readiness {
        id: tool.id(),
        label: tool.label(),
        ready,
        notes,
        fixes,
    }
}

/// Whether the server passes the GPU to this tool's jobs.
fn uses_gpu(config: &ServeConfig, tool: &dyn Tool) -> bool {
    (tool.uses_gpu() || tool.gpu_optional()) && config.gpu.available && !config.cpu
}

/// How a ready tool runs.
fn how(config: &ServeConfig, tool: &dyn Tool) -> String {
    match config.runner {
        RunnerKind::Simulate => "simulated, results are placeholders".to_string(),
        RunnerKind::Slurm => {
            "the image is checked at startup; run neurodesk-compute check-slurm for each profile"
                .to_string()
        }
        _ if uses_gpu(config, tool) => match &config.gpu.name {
            Some(name) => format!("runs on {name}"),
            None => "runs on the GPU".to_string(),
        },
        _ if tool.uses_gpu() => "runs on the CPU (--cpu), much more slowly".to_string(),
        _ if tool.gpu_optional() => {
            "runs on the CPU; an NVIDIA GPU would make it faster".to_string()
        }
        _ => "runs on the CPU, needs no GPU".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn config(runner: RunnerKind, gpu: bool, cpu: bool) -> ServeConfig {
        let mut config = ServeConfig::simulated(PathBuf::from("/nonexistent"), "t");
        config.runner = runner;
        config.gpu.available = gpu;
        config.cpu = cpu;
        config
    }

    fn report(config: &ServeConfig, host: &Host, image_present: bool) -> Vec<Readiness> {
        let offered = tools::available(config, tools::registry());
        tools::registry()
            .iter()
            .map(|tool| {
                let offered = tools::find(&offered, tool.id()).is_some();
                readiness(config, host, tool.as_ref(), offered, image_present)
            })
            .collect()
    }

    fn ready(report: &[Readiness]) -> Vec<&str> {
        report
            .iter()
            .filter(|tool| tool.ready)
            .map(|tool| tool.id)
            .collect()
    }

    fn with_gpu() -> Host {
        Host {
            runner_problem: None,
            docker_gpu: true,
        }
    }

    #[test]
    fn a_host_without_a_gpu_is_ready_for_every_tool_but_nesvor() {
        let config = config(RunnerKind::Docker, false, false);
        let report = report(&config, &Host::default(), true);
        assert_eq!(ready(&report), ["sct", "histo2mri"]);
        let nesvor = report[0].to_string();
        assert!(
            nesvor.starts_with("[--] NeSVoR (nesvor): not ready; no NVIDIA GPU"),
            "{nesvor}"
        );
        assert!(
            nesvor.contains("\n     fix: Start the server on"),
            "{nesvor}"
        );
        assert!(nesvor.contains("--cpu"), "{nesvor}");
    }

    #[test]
    fn every_docker_tool_is_ready_with_a_gpu_or_with_cpu_mode() {
        for (config, host) in [
            (config(RunnerKind::Docker, true, false), with_gpu()),
            (config(RunnerKind::Docker, false, true), Host::default()),
        ] {
            assert_eq!(
                ready(&report(&config, &host, true)),
                ["nesvor", "sct", "histo2mri"]
            );
        }
    }

    #[test]
    fn a_missing_image_names_the_pull_command_of_that_tool() {
        let config = config(RunnerKind::Docker, true, false);
        let report = report(&config, &with_gpu(), false);
        assert_eq!(ready(&report), Vec::<&str>::new());
        for (tool, image) in [
            (&report[0], crate::NESVOR_DOCKER_IMAGE),
            (&report[1], tools::registry()[1].pinned_image().unwrap()),
            (&report[2], tools::registry()[2].pinned_image().unwrap()),
        ] {
            assert_eq!(tool.fixes, [format!("docker pull {image}")]);
        }
    }

    #[test]
    fn docker_without_the_nvidia_toolkit_stops_only_tools_given_the_gpu() {
        let config = config(RunnerKind::Docker, true, false);
        let report = report(&config, &Host::default(), true);
        assert_eq!(ready(&report), ["sct"]);
        assert!(report[0].fixes[0].contains("NVIDIA Container Toolkit"));
    }

    #[test]
    fn an_unusable_runner_or_a_runner_without_the_tool_is_not_ready() {
        let host = Host {
            runner_problem: Some("Docker is not reachable".to_string()),
            docker_gpu: false,
        };
        let docker = config(RunnerKind::Docker, true, false);
        assert_eq!(ready(&report(&docker, &host, true)), Vec::<&str>::new());

        let apptainer = config(RunnerKind::Apptainer, true, false);
        let report = report(&apptainer, &Host::default(), true);
        assert_eq!(ready(&report), ["nesvor"]);
        assert_eq!(report[1].fixes, ["use --runner docker"]);
        assert!(report[3].fixes[0].contains("cryo-em"));
    }
}
