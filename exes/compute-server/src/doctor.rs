//! What `neurodesk-compute doctor` says about each tool: whether this host can
//! run its jobs and, if not, what to do.

use std::fmt;
use std::path::Path;

use crate::config::{RunnerKind, ServeConfig, StartupWarning};
use crate::gpu::{old_driver, unsupported_gpu, GpuState};
use crate::tools::{Layout, Tool};
use crate::NESVOR_SIMG_URL;

/// Outcome used both for the printed status and for the exit code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadinessState {
    /// No known blocker or incomplete container check.
    Ready,
    /// A specific blocker was found.
    NotReady,
    /// The container check timed out without a known blocker.
    Unconfirmed,
}

/// One tool's line in the report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Readiness {
    /// Tool identifier.
    pub id: &'static str,
    /// The tool's name.
    pub label: &'static str,
    /// Whether jobs of this tool can start.
    pub state: ReadinessState,
    /// How a ready tool runs, or what is missing.
    pub notes: Vec<String>,
    /// Commands or steps that fix what is missing.
    pub fixes: Vec<String>,
}

impl fmt::Display for Readiness {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (mark, state) = match self.state {
            ReadinessState::Ready => ("ok", "ready"),
            ReadinessState::Unconfirmed => ("--", "unconfirmed"),
            ReadinessState::NotReady => ("--", "not ready"),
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

/// How to make `python3` the interpreter that has NeSVoR, given the `nesvor`
/// script on `PATH`: the script finds its virtual environment by itself, a job
/// on the CPU does not.
pub fn python_fix(nesvor: Option<&Path>) -> String {
    let activate = nesvor
        .and_then(|script| script.canonicalize().ok())
        .map(|script| script.with_file_name("activate"))
        .filter(|activate| activate.is_file())
        .map_or("<environment>/bin/activate".to_string(), |activate| {
            activate.display().to_string()
        });
    format!("activate the virtual environment that has NeSVoR first (. {activate})")
}

/// Whether this host can run `tool`. `runner_problem` says why the selected
/// runner cannot start any job and how to fix that; `image_present` whether
/// [`image`] is on the host, which is ignored for runners without one.
pub fn readiness(
    config: &ServeConfig,
    runner_problem: Option<(&str, &str)>,
    tool: &dyn Tool,
    offered: bool,
    image_present: bool,
) -> Readiness {
    let mut notes = Vec::new();
    let mut fixes = Vec::new();
    let mut state = ReadinessState::Ready;
    let mut problem = |note: String, fix: String| {
        state = ReadinessState::NotReady;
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
    } else if let Some((note, fix)) = runner_problem {
        problem(note.to_string(), fix.to_string());
    } else {
        if let Some(image) = image(config, tool) {
            if !image_present {
                let command = pull_command(config, image).unwrap_or_default();
                problem(format!("image {image} is missing"), command.join(" "));
            }
        }
        let gpu = config.gpu.info(tool.pinned_image());
        if let Some(gpu) = gpu.problem().filter(|_| tool.uses_gpu()) {
            problem(gpu.reason, gpu.fix.to_string());
        }
    }
    if state == ReadinessState::Ready {
        if config.startup_warning == Some(StartupWarning::Unconfirmed) {
            state = ReadinessState::Unconfirmed;
            notes.push("the Apptainer check timed out".into());
            fixes.push("try a job with serve. If startup stays slow, check for squashfuse".into());
        } else {
            notes.push(how(config, tool));
        }
    }
    Readiness {
        id: tool.id(),
        label: tool.label(),
        state,
        notes,
        fixes,
    }
}

/// How a ready tool runs.
fn how(config: &ServeConfig, tool: &dyn Tool) -> String {
    let gpu = config.gpu.info(tool.pinned_image());
    let uses_gpu = tool.uses_gpu() || tool.gpu_optional();
    match config.runner {
        RunnerKind::Simulate => "simulated, results are placeholders".to_string(),
        RunnerKind::Slurm => {
            "not checked here: the cluster's accounting, profiles and image checksum, which the \
             server checks at startup, and the compute nodes; run neurodesk-compute check-slurm \
             for each profile"
                .to_string()
        }
        _ if !uses_gpu => "runs on the CPU, needs no GPU".to_string(),
        _ => match (gpu.state, gpu.name) {
            (GpuState::Works, Some(name)) => format!("runs on {name}"),
            (GpuState::Works, None) => "runs on the GPU".to_string(),
            (GpuState::Unknown(reason), _) => {
                format!("is tried on the GPU, which could not be confirmed ({reason})")
            }
            (GpuState::Refused(error), _) if old_driver(&error) => format!(
                "runs on the CPU, because the NVIDIA driver is too old ({error}); update it to \
                 use the GPU"
            ),
            (GpuState::Refused(error), _) if unsupported_gpu(&error) => {
                format!("runs on the CPU, because {error}")
            }
            (GpuState::Refused(error), _) => format!(
                "runs on the CPU, because Docker cannot pass the GPU to containers ({error}); \
                 check the NVIDIA driver and Container Toolkit to use it"
            ),
            (GpuState::Missing(_), _) => {
                "runs on the CPU; an NVIDIA GPU would make it faster".to_string()
            }
            (GpuState::NotUsed, _) => "runs on the CPU (--cpu), much more slowly".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::Gpu;
    use crate::tools;
    use std::path::PathBuf;

    const TOOLKIT_ERROR: &str = "could not select device driver";
    const OLD_DRIVER: &str = "requirement error: unsatisfied condition: cuda>=12.0";

    fn config(runner: RunnerKind, gpu: GpuState, cpu: bool) -> ServeConfig {
        let mut config = ServeConfig::simulated(PathBuf::from("/nonexistent"), "t");
        config.runner = runner;
        config.gpu = Gpu::fixed(gpu).into();
        config.cpu = cpu;
        config
    }

    fn report(
        config: &ServeConfig,
        problem: Option<(&str, &str)>,
        image_present: bool,
    ) -> Vec<Readiness> {
        let offered = tools::available(config, tools::registry());
        tools::registry()
            .iter()
            .map(|tool| {
                let offered = tools::find(&offered, tool.id()).is_some();
                readiness(config, problem, tool.as_ref(), offered, image_present)
            })
            .collect()
    }

    fn ready(report: &[Readiness]) -> Vec<&str> {
        report
            .iter()
            .filter(|tool| tool.state == ReadinessState::Ready)
            .map(|tool| tool.id)
            .collect()
    }

    #[test]
    fn a_confirmed_problem_with_the_gpu_stops_only_the_tool_that_needs_it() {
        for (state, reason, fix) in [
            (
                GpuState::Missing("nvidia-smi is not installed".into()),
                "No NVIDIA GPU was detected (nvidia-smi is not installed)",
                "--cpu",
            ),
            (
                GpuState::Refused(TOOLKIT_ERROR.into()),
                "Docker cannot pass the GPU to containers (could not select device driver)",
                "NVIDIA Container Toolkit",
            ),
            (
                GpuState::Refused(OLD_DRIVER.into()),
                "The NVIDIA driver is too old (requirement error: unsatisfied condition: cuda>=12.0)",
                "Update the NVIDIA driver",
            ),
            (
                GpuState::Refused(
                    "this GPU (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image \
                     (CUDA error: no kernel image is available for execution on the device)"
                        .into(),
                ),
                "This GPU (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image \
                 (CUDA error: no kernel image is available for execution on the device)",
                "Turing",
            ),
        ] {
            let report = report(&config(RunnerKind::Docker, state, false), None, true);
            assert_eq!(ready(&report), ["sct", "histo2mri"]);
            assert_eq!(report[0].notes, [reason]);
            assert!(report[0].fixes[0].contains(fix), "{}", report[0]);
            assert!(report[2].notes[0].starts_with("runs on the CPU"));
            assert!(
                !report[2].notes[0].contains("Docker cannot pass")
                    || reason.starts_with("Docker cannot pass"),
                "{}",
                report[2]
            );
        }
    }

    #[test]
    fn every_docker_tool_is_ready_with_a_gpu_or_with_cpu_mode() {
        for (gpu, cpu) in [(GpuState::Works, false), (GpuState::NotUsed, true)] {
            assert_eq!(
                ready(&report(&config(RunnerKind::Docker, gpu, cpu), None, true)),
                ["nesvor", "sct", "histo2mri"]
            );
        }
    }

    #[test]
    fn an_unconfirmed_gpu_is_tried_and_says_why_it_is_not_confirmed() {
        let gpu = GpuState::Unknown("docker timed out after 60s".into());
        let report = report(&config(RunnerKind::Docker, gpu, false), None, true);
        assert_eq!(ready(&report), ["nesvor", "sct", "histo2mri"]);
        for tool in [&report[0], &report[2]] {
            assert!(
                tool.notes[0].contains("docker timed out after 60s"),
                "{tool}"
            );
        }
    }

    #[test]
    fn a_missing_image_names_the_pull_command_of_that_tool() {
        let config = config(RunnerKind::Docker, GpuState::Works, false);
        let report = report(&config, None, false);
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
    fn an_unusable_runner_or_a_runner_without_the_tool_is_not_ready() {
        let docker = config(RunnerKind::Docker, GpuState::Works, false);
        let problem = Some(("Docker is not reachable", "start Docker"));
        let unreachable = report(&docker, problem, true);
        assert_eq!(ready(&unreachable), Vec::<&str>::new());
        assert_eq!(unreachable[0].fixes, ["start Docker"]);

        let apptainer = config(RunnerKind::Apptainer, GpuState::Works, false);
        let report = report(&apptainer, None, true);
        assert_eq!(ready(&report), ["nesvor"]);
        assert_eq!(report[1].fixes, ["use --runner docker"]);
        assert!(report[3].fixes[0].contains("cryo-em"));
    }

    #[test]
    fn the_python_hint_names_the_environment_of_the_nesvor_script() {
        let environment = tempfile::tempdir().unwrap();
        let script = environment.path().join("nesvor");
        std::fs::write(&script, "").unwrap();
        assert!(python_fix(Some(&script)).contains("<environment>/bin/activate"));
        let activate = environment.path().join("activate");
        std::fs::write(&activate, "").unwrap();
        let name = activate.canonicalize().unwrap().display().to_string();
        assert!(python_fix(Some(&script)).contains(&name));
        assert!(python_fix(None).contains("<environment>/bin/activate"));
    }
}
