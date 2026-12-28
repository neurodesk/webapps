//! `neurodesk-compute check-slurm`: a short job through the same template as
//! every project job. Inside the container it checks that the image runs,
//! every data root is readable, the projects directory and `/tmp` are
//! writable, the allocated GPUs are visible, and that a canary directory named
//! by `APPTAINER_BIND`, `APPTAINER_MOUNT` and `SINGULARITY_BIND` in the
//! submitting environment, and the server's data directory, stay invisible.

use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

use super::checks::slurm;
use super::commands::{JobState, SbatchError, Slurm};
use super::config::{script_safe_path, Scratch};
use super::script::{self, quote, Script, Step};
use super::{check_dir, job_name, SlurmSettings};
use crate::examples;
use crate::roots::DataRoot;
use crate::runner::apptainer::{starts_unpacking, SETUID_MOUNT_ERROR, UNPACK_SPACE_FACTOR};

/// Which CLI command started the probe, used to tailor recovery hints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// `neurodesk-compute check-slurm` against an existing `slurm.json`.
    CheckSlurm,
    /// `neurodesk-compute cryo-em` quick start, which creates `slurm.json`.
    CryoEm,
}

/// Minimum free space in node scratch (1 GiB) kept while a probe unpacks a SIF.
const MIN_UNPACK_FLOOR_BYTES: u64 = 1024 * 1024 * 1024;

/// Free-space floor in KiB below which a probe stops unpacking a SIF:
/// one quarter of the image size, at least 1 GiB.
pub(super) fn unpack_floor_kib(image_bytes: u64) -> u64 {
    (image_bytes / 4).max(MIN_UNPACK_FLOOR_BYTES).div_ceil(1024)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LowSpace {
    avail_kib: u64,
    dir: String,
}

fn parse_low_space(log: &str) -> Option<LowSpace> {
    log.lines().find_map(|line| {
        let rest = line.strip_prefix("NEURODESK_PROBE_LOW_SPACE ")?;
        let (head, dir) = rest.split_once(" dir=")?;
        let (avail, floor) = head.split_once(' ')?;
        let avail_kib = avail.strip_prefix("avail_kib=")?.parse().ok()?;
        let _floor_kib: u64 = floor.strip_prefix("floor_kib=")?.parse().ok()?;
        Some(LowSpace {
            avail_kib,
            dir: dir.trim().to_string(),
        })
    })
}

/// Variables a site module could use to add mounts; the probe sets them.
pub const BIND_VARIABLES: &[&str] = &["APPTAINER_BIND", "APPTAINER_MOUNT", "SINGULARITY_BIND"];

/// The probe's findings.
#[derive(Debug)]
pub struct Report {
    lines: Vec<(bool, String)>,
    notes: String,
    /// The probe's directory, kept when a check failed.
    kept: Option<std::path::PathBuf>,
}

impl Report {
    /// Whether every check passed.
    pub fn passed(&self) -> bool {
        !self.lines.is_empty() && self.lines.iter().all(|(ok, _)| *ok)
    }

    /// One line per check.
    pub fn render(&self) -> String {
        let mut text: String = self
            .lines
            .iter()
            .map(|(ok, line)| format!("[{}] {line}\n", if *ok { "pass" } else { "FAIL" }))
            .collect();
        text.push_str(&self.notes);
        if let Some(kept) = &self.kept {
            text.push_str(&format!(
                "probe output kept in {} (run.out, run.err, job.sbatch)\n",
                kept.display()
            ));
        }
        text
    }
}

/// The checks the probe runs, in report order.
fn expected(roots: &[DataRoot], gpus: u32) -> Vec<String> {
    let mut checks = vec!["image".to_string()];
    checks.extend(roots.iter().map(|root| format!("data-root:{}", root.id)));
    checks.extend(["projects", "tmp", "isolation"].map(String::from));
    if gpus > 0 {
        checks.push("gpus".into());
    }
    checks
}

/// The shell program the probe runs inside the container.
pub fn program(roots: &[DataRoot], canary: &Path, data_dir: &Path, gpus: u32) -> String {
    let mut text = String::from(
        "check() { label=$1; shift; if \"$@\" >/dev/null; then echo \"PROBE $label pass\"; else echo \"PROBE $label fail\"; fi; }\n",
    );
    text.push_str("echo 'PROBE image pass'\n");
    for root in roots {
        text.push_str(&format!(
            "check data-root:{} ls {}\n",
            root.id,
            quote(&root.container_path())
        ));
    }
    text.push_str("check projects sh -c 'touch /project/.probe && rm /project/.probe'\n");
    text.push_str("check tmp sh -c 'touch /tmp/.probe && rm /tmp/.probe'\n");
    let hidden = [
        canary.to_path_buf(),
        canary.join("secret"),
        data_dir.join("token"),
    ];
    let tests: Vec<String> = hidden
        .iter()
        .map(|path| format!("[ ! -e {} ]", quote(&path.display().to_string())))
        .collect();
    text.push_str(&format!(
        "check isolation sh -c {}\n",
        quote(&tests.join(" && "))
    ));
    if gpus > 0 {
        text.push_str("n=$(nvidia-smi -L 2>/dev/null | grep -c '^GPU' || true)\n");
        text.push_str(&format!(
            "if [ \"${{n:-0}}\" -ge {gpus} ]; then echo \"PROBE gpus pass $n visible\"; else echo \"PROBE gpus fail ${{n:-0}} of {gpus} visible\"; fi\n"
        ));
    }
    text
}

/// Submits the probe for `profile` and waits up to `timeout` for its report.
pub async fn check(
    settings: &SlurmSettings,
    data_dir: &Path,
    roots: &[DataRoot],
    profile: &str,
    timeout: Duration,
    source: Source,
) -> Result<Report, String> {
    let config = &settings.config;
    let profile = config
        .profiles
        .list()
        .iter()
        .find(|candidate| candidate.name == profile)
        .ok_or_else(|| format!("unknown profile '{profile}'"))?;
    script_safe_path(data_dir).map_err(|error| format!("data directory: {error}"))?;
    let id = format!("check-{}", &crate::api::new_job_id()[..12]);
    let name = job_name(&id);
    let project_dir = data_dir.join("projects").join(format!(".{id}"));
    let job_dir = project_dir.join("Check/job001");
    let canary = check_dir(data_dir).join(format!("canary-{id}"));
    let io = |error: std::io::Error| error.to_string();
    std::fs::create_dir_all(&job_dir).map_err(io)?;
    std::fs::create_dir_all(&canary).map_err(io)?;
    std::fs::write(canary.join("secret"), "must stay invisible").map_err(io)?;
    let steps = [Step {
        argv: vec![
            "/bin/sh".into(),
            "-c".into(),
            program(roots, &canary, data_dir, profile.gpus),
        ],
        ranks: None,
    }];
    let image_bytes = std::fs::metadata(&config.image)
        .ok()
        .map(|meta| meta.len())
        .filter(|&len| len > 0);
    let floor_kib = unpack_floor_kib(image_bytes.unwrap_or(0));
    let text = script::render_probe(
        &Script {
            name: &name,
            job_dir: &job_dir,
            project_dir: &project_dir,
            roots,
            profile,
            userns: config.userns,
            gpu: profile.gpus > 0,
            apptainer: &config.apptainer,
            image: &config.image,
            scratch: &config.scratch,
            steps: &steps,
        },
        floor_kib,
    );
    let script_path = job_dir.join("job.sbatch");
    std::fs::write(&script_path, text).map_err(io)?;
    let slurm = slurm(settings);
    let canary_text = canary.display().to_string();
    let env: Vec<(&str, &str)> = BIND_VARIABLES
        .iter()
        .map(|name| (*name, canary_text.as_str()))
        .collect();
    let config_ref = settings
        .config_path
        .as_ref()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|| "slurm.json".to_string());
    let slurm_id = slurm
        .sbatch(&script_path, &name, &job_dir, &env)
        .await
        .map_err(|error| match error {
            SbatchError::Rejected(message) => {
                format!("sbatch refused the probe: {message}; edit {config_ref} to fix the profile")
            }
            SbatchError::Unknown(message) => {
                format!("unclear whether Slurm accepted the probe ({name}): {message}")
            }
        })?;
    let ended = wait(&slurm, &slurm_id, timeout, settings.timings.poll).await;
    let mut lines = Vec::new();
    match &ended {
        Some(state) => lines.push((
            state.state == "COMPLETED",
            format!(
                "Slurm job {slurm_id} ended {} (exit {})",
                state.state, state.exit
            ),
        )),
        None => {
            let _ = slurm.cancel(&slurm_id).await;
            lines.push((
                false,
                format!(
                    "Slurm job {slurm_id} did not finish within {}s",
                    timeout.as_secs()
                ),
            ));
        }
    }
    let output = std::fs::read_to_string(job_dir.join("run.out")).unwrap_or_default();
    for check in expected(roots, profile.gpus) {
        let result = output.lines().find_map(|line| {
            let rest = line.strip_prefix("PROBE ")?;
            let (label, verdict) = rest.split_once(' ')?;
            (label == check).then(|| verdict.to_string())
        });
        lines.push(match result {
            Some(verdict) => (verdict.starts_with("pass"), format!("{check}: {verdict}")),
            None => (false, format!("{check}: no result")),
        });
    }
    let mut report = Report {
        lines,
        kept: None,
        notes: String::new(),
    };
    // Keep the check bounded even when unsquashfs logs thousands of errors.
    // Do not echo arbitrary node output to the terminal.
    if let Ok(stderr) = std::fs::File::open(job_dir.join("run.err")) {
        let mut bytes = Vec::new();
        let _ = stderr.take(1024 * 1024).read_to_end(&mut bytes);
        let log = String::from_utf8_lossy(&bytes);
        let cancelled = ended
            .as_ref()
            .is_some_and(|state| state.state == "CANCELLED");
        let low_space = (!report.passed()).then(|| parse_low_space(&log)).flatten();
        let unpacking = log.lines().any(starts_unpacking);
        let tmpdir_way = matches!(&config.scratch, Scratch::Variable(name) if name == "TMPDIR")
            .then_some(", or start with TMPDIR pointing to a folder with more space (when Slurm forwards TMPDIR to jobs)")
            .unwrap_or("");
        let ways_out = format!(
            "Put squashfuse_ll or squashfuse on PATH before starting (Apptainer can mount the image directly when available), set \"scratch\" in {config_ref} to a folder with more space{tmpdir_way}."
        );
        let low_space_handled = if let Some(low) = &low_space {
            let dir = if low.dir.is_empty() {
                match &config.scratch {
                    Scratch::Path(path) => path.display().to_string(),
                    Scratch::Variable(name) => format!("${name}"),
                }
            } else {
                low.dir.clone()
            };
            let avail = examples::size(low.avail_kib.saturating_mul(1024));
            let allow_space = match image_bytes {
                Some(bytes) => {
                    let need = examples::size(bytes.saturating_mul(UNPACK_SPACE_FACTOR));
                    format!(
                        "Allow roughly {UNPACK_SPACE_FACTOR}x the image size ({need}) per concurrent job."
                    )
                }
                None => format!(
                    "Allow roughly {UNPACK_SPACE_FACTOR}x the image size per concurrent job."
                ),
            };
            report.notes.push_str(&format!(
                "hint: Stopped the probe while unpacking the image because only {avail} was left in {dir}. {allow_space} {ways_out}\n"
            ));
            true
        } else if !report.passed() && cancelled && unpacking {
            let scratch = match &config.scratch {
                Scratch::Path(path) => path.display().to_string(),
                Scratch::Variable(name) => format!("${name}"),
            };
            report.notes.push_str(&format!(
                "hint: The probe was cancelled while Apptainer was unpacking the image into {scratch}, likely because node scratch ran low on free space. Allow roughly {UNPACK_SPACE_FACTOR}x the image size per concurrent job. {ways_out}\n"
            ));
            true
        } else {
            if unpacking {
                let scratch = match &config.scratch {
                    Scratch::Path(path) => path.display().to_string(),
                    Scratch::Variable(name) => format!("${name}"),
                };
                report.notes.push_str(&format!(
                    "[warn] Apptainer started unpacking the SIF into a temporary sandbox in {scratch}. Each launch can be slow. Allow roughly {UNPACK_SPACE_FACTOR}x the image size per concurrent job or ask the site to enable direct SIF mounts.\n"
                ));
            }
            false
        };
        if !report.passed() && log.contains(SETUID_MOUNT_ERROR) {
            let fix = match source {
                Source::CryoEm => format!(
                    "Add \"userns\": true to {config_ref} to pass --userns to jobs, or rename {config_ref} and restart cryo-em with APPTAINER_USERNS=1 (read only when writing a new file)."
                ),
                Source::CheckSlurm => format!(
                    "Add \"userns\": true to {config_ref} so batch jobs pass --userns to Apptainer."
                ),
            };
            report.notes.push_str(&format!(
                "hint: Setuid Apptainer refused to mount the SIF image (\"{SETUID_MOUNT_ERROR}\"). {fix} With --userns, Apptainer can mount the image directly when squashfuse_ll or squashfuse is available (for example on PATH or in Apptainer's libexec or system bin directory); otherwise it unpacks into scratch.\n"
            ));
        }
        if !report.passed()
            && !low_space_handled
            && log.to_ascii_lowercase().contains("no space left on device")
        {
            report.notes.push_str(&format!(
                "hint: The probe reported no space left on device. Check free space and quotas in node scratch and the data directory. You can change scratch in {config_ref}.\n"
            ));
        }
    }
    let _ = std::fs::remove_dir_all(&canary);
    if report.passed() {
        let _ = std::fs::remove_dir_all(&project_dir);
    } else {
        report.kept = Some(job_dir);
    }
    Ok(report)
}

/// Polls until Slurm reports a terminal state, or `None` at the deadline.
async fn wait(slurm: &Slurm, id: &str, timeout: Duration, poll: Duration) -> Option<JobState> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let queued = slurm
            .queue()
            .await
            .map(|queue| queue.contains_key(id))
            .unwrap_or(true);
        if !queued {
            let known = match slurm.accounting(id).await {
                Ok(Some(state)) => Some(state),
                _ => slurm.control(id).await.ok().flatten(),
            };
            if let Some(state) = known.filter(JobState::is_terminal) {
                return Some(state);
            }
        }
        tokio::time::sleep(poll).await;
    }
    None
}
