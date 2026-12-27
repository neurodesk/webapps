//! `sbatch`, `squeue`, `sacct`, `scontrol` and `scancel`, each with a
//! deadline, and the parsing of their answers.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use chrono::{DateTime, Utc};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// The five commands the runner uses.
pub const COMMANDS: &[&str] = &["sbatch", "squeue", "sacct", "scontrol", "scancel"];

/// How the runner calls Slurm.
#[derive(Debug, Clone)]
pub struct Slurm {
    /// `PATH` for the commands; `None` inherits the server's.
    pub path: Option<OsString>,
    /// Deadline of one call.
    pub timeout: Duration,
    /// The server's user, for `sacct -u`.
    pub user: String,
}

/// The finished output of a command.
pub struct Output {
    /// Exit status was 0.
    pub ok: bool,
    /// Standard output.
    pub stdout: String,
    /// Standard error.
    pub stderr: String,
}

/// A job in `squeue`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueueEntry {
    /// Job name.
    pub name: String,
    /// State (`PENDING`, `RUNNING`, …).
    pub state: String,
    /// Pending reason (`Priority`), `None` when Slurm reports none.
    pub reason: Option<String>,
}

/// A job's state from accounting or `scontrol`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobState {
    /// First word of the state (`CANCELLED by 1000` → `CANCELLED`).
    pub state: String,
    /// `exit:signal`.
    pub exit: String,
}

impl JobState {
    /// Whether Slurm considers the job finished.
    pub fn is_terminal(&self) -> bool {
        Self::terminal_state(&self.state)
    }

    /// Also used to recognize stale scheduler states in older job records.
    pub(crate) fn terminal_state(state: &str) -> bool {
        !matches!(
            state,
            "PENDING"
                | "RUNNING"
                | "REQUEUED"
                | "RESIZING"
                | "SUSPENDED"
                | "CONFIGURING"
                | "COMPLETING"
                | "STAGE_OUT"
                | "SIGNALING"
                | "REQUEUE_HOLD"
                | "REQUEUE_FED"
                | "RESV_DEL_HOLD"
                | "STOPPED"
        )
    }
}

/// Why `sbatch` gave no job id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SbatchError {
    /// Slurm refused the job; it was not submitted.
    Rejected(String),
    /// The answer was lost; the job may or may not exist.
    Unknown(String),
}

/// `sacct -S` and `scontrol` take local time.
pub fn slurm_time(time: DateTime<Utc>) -> String {
    time.with_timezone(&chrono::Local)
        .format("%Y-%m-%dT%H:%M:%S")
        .to_string()
}

/// Kills the command's process group on timeout or cancellation so a site
/// wrapper script around `sbatch` cannot leave the real `sbatch` running.
struct KillGroup {
    #[cfg(unix)]
    pid: Option<u32>,
}

impl KillGroup {
    fn new(child: &tokio::process::Child) -> Self {
        Self {
            #[cfg(unix)]
            pid: child.id(),
        }
    }

    fn disarm(&mut self) {
        #[cfg(unix)]
        {
            self.pid = None;
        }
    }

    async fn kill_now(&mut self, child: &mut tokio::process::Child) {
        #[cfg(unix)]
        if let Some(pid) = self.pid.take() {
            let group = format!("-{pid}");
            let killed = Command::new("kill")
                .args(["-KILL", "--", &group])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
            if !killed.is_ok_and(|status| status.success()) {
                let _ = child.start_kill();
            }
        }
        #[cfg(not(unix))]
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
}

impl Drop for KillGroup {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid.take() {
            let group = format!("-{pid}");
            let _ = std::process::Command::new("kill")
                .args(["-KILL", "--", &group])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

/// Whether `stderr` from `sbatch` reports only known definitive Slurm refusals
/// on its `Batch job submission failed:` line(s) (complete messages from
/// SchedMD's `src/common/slurm_errno.c`, 23.11 and 25.11). Other lines of
/// stderr are ignored, and if any `Batch job submission failed:` line is not a
/// known refusal, the job is reconciled by name.
fn is_sbatch_refusal(stderr: &str) -> bool {
    const REFUSALS: &[&str] = &[
        "invalid partition name specified",
        "no partition specified or system default partition",
        "invalid account or account/partition combination specified",
        "invalid qos specification",
        "invalid qos specification, relative qos can only be used in a single partition per cluster.",
        "requested node configuration is not available",
        "requested partition configuration not available now",
        "requested time limit is invalid (missing or exceeds some limit)",
        "time limit specification required, but not provided",
        "job violates accounting/qos policy (job submit limit, user's size and/or time limits)",
        "access/permission denied",
        "user's group not permitted to use this partition",
        "memory required by task is not available",
        "invalid generic resource (gres) specification",
        "invalid gres specification (with and without type identification)",
        "duplicate generic resource (gres) specification",
        "requested gres option unsupported by configured selecttype plugin",
        "invalid trackable resource (tres) specification",
        "invalid feature specification",
        "requested reservation is invalid",
        "access denied to requested reservation",
        "node count specification invalid",
        "cpu count specification invalid",
        "task count specification invalid",
        "more processors requested than permitted",
        "required partition not available (inactive or drain)",
        "partition in down state",
        "system submissions disabled",
    ];
    let mut reasons = stderr.lines().filter_map(|line| {
        let (_, rest) = line.split_once("Batch job submission failed:")?;
        Some(rest.trim().to_ascii_lowercase())
    });
    let Some(first) = reasons.next() else {
        return false;
    };
    std::iter::once(first)
        .chain(reasons)
        .all(|reason| REFUSALS.contains(&reason.as_str()))
}

impl Slurm {
    /// Runs one command with the deadline.
    pub async fn call(
        &self,
        program: &str,
        args: &[&str],
        env: &[(&str, &str)],
        directory: Option<&Path>,
    ) -> Result<Output, String> {
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        if let Some(path) = &self.path {
            command.env("PATH", path);
        }
        for (name, value) in env {
            command.env(name, value);
        }
        if let Some(directory) = directory {
            command.current_dir(directory);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("cannot run {program}: {error}"))?;
        let mut guard = KillGroup::new(&child);
        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        let result = {
            let read_out = async {
                let mut buf = Vec::new();
                if let Some(out) = stdout.as_mut() {
                    out.read_to_end(&mut buf).await?;
                }
                Ok::<_, io::Error>(buf)
            };
            let read_err = async {
                let mut buf = Vec::new();
                if let Some(err) = stderr.as_mut() {
                    err.read_to_end(&mut buf).await?;
                }
                Ok::<_, io::Error>(buf)
            };
            tokio::time::timeout(self.timeout, async {
                tokio::try_join!(child.wait(), read_out, read_err)
            })
            .await
        };
        drop(stdout);
        drop(stderr);
        match result {
            Ok(Ok((status, out, err))) => {
                guard.disarm();
                Ok(Output {
                    ok: status.success(),
                    stdout: String::from_utf8_lossy(&out).into_owned(),
                    stderr: String::from_utf8_lossy(&err).trim().to_string(),
                })
            }
            Ok(Err(error)) => {
                guard.kill_now(&mut child).await;
                Err(format!("cannot run {program}: {error}"))
            }
            Err(_) => {
                guard.kill_now(&mut child).await;
                Err(format!(
                    "{program} timed out after {}s",
                    self.timeout.as_secs()
                ))
            }
        }
    }

    async fn checked(&self, program: &str, args: &[&str]) -> Result<String, String> {
        let output = self.call(program, args, &[], None).await?;
        if output.ok {
            Ok(output.stdout)
        } else {
            Err(format!("{program} failed: {}", output.stderr))
        }
    }

    /// `sbatch --parsable --job-name <name> <script>` in the job directory.
    /// Passing `--job-name` on the command line overrides any inherited
    /// `SBATCH_JOB_NAME` environment variable so reconciliation by name works.
    pub async fn sbatch(
        &self,
        script: &Path,
        name: &str,
        directory: &Path,
        env: &[(&str, &str)],
    ) -> Result<String, SbatchError> {
        let script = script.display().to_string();
        let output = self
            .call(
                "sbatch",
                &["--parsable", "--job-name", name, &script],
                env,
                Some(directory),
            )
            .await
            .map_err(SbatchError::Unknown)?;
        if !output.ok {
            return Err(if is_sbatch_refusal(&output.stderr) {
                SbatchError::Rejected(output.stderr)
            } else {
                SbatchError::Unknown(if output.stderr.is_empty() {
                    "sbatch exited with an error and no message".to_string()
                } else {
                    output.stderr
                })
            });
        }
        let id = output
            .stdout
            .trim()
            .split(';')
            .next()
            .unwrap_or("")
            .to_string();
        if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit() || byte == b'_') {
            return Err(SbatchError::Unknown(format!(
                "sbatch answered '{}'",
                output.stdout.trim()
            )));
        }
        Ok(id)
    }

    /// `sbatch --test-only <script>`.
    pub async fn test_only(&self, script: &Path, directory: &Path) -> Result<(), String> {
        let script = script.display().to_string();
        let output = self
            .call("sbatch", &["--test-only", &script], &[], Some(directory))
            .await?;
        if output.ok {
            Ok(())
        } else {
            Err(output.stderr)
        }
    }

    /// One `squeue --me` for every job of the user.
    pub async fn queue(&self) -> Result<HashMap<String, QueueEntry>, String> {
        let stdout = self
            .checked("squeue", &["--me", "--noheader", "--format=%i|%j|%T|%r"])
            .await?;
        let mut jobs = HashMap::new();
        for line in stdout.lines() {
            let mut fields = line.trim().splitn(4, '|');
            let (Some(id), Some(name), Some(state)) = (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            let reason = fields
                .next()
                .map(str::trim)
                .filter(|reason| !reason.is_empty() && *reason != "None")
                .map(str::to_string);
            jobs.insert(
                id.trim().to_string(),
                QueueEntry {
                    name: name.trim().to_string(),
                    state: state.trim().to_string(),
                    reason,
                },
            );
        }
        Ok(jobs)
    }

    /// Ids of the user's jobs named `name` known to `slurmctld` (including recently finished ones).
    pub async fn queued_named(&self, name: &str) -> Result<Vec<String>, String> {
        let stdout = self
            .checked(
                "squeue",
                &[
                    "--me",
                    "--states=all",
                    "--noheader",
                    "--name",
                    name,
                    "--format=%i",
                ],
            )
            .await?;
        Ok(ids(&stdout))
    }

    /// Ids of the user's accounted jobs named `name` submitted between `since` and `until`.
    pub async fn accounted_named(
        &self,
        name: &str,
        since: DateTime<Utc>,
        until: DateTime<Utc>,
    ) -> Result<Vec<String>, String> {
        let since = slurm_time(since);
        let until = slurm_time(until);
        let stdout = self
            .checked(
                "sacct",
                &[
                    "-u",
                    &self.user,
                    "--name",
                    name,
                    "-S",
                    &since,
                    "-E",
                    &until,
                    "-X",
                    "-n",
                    "-P",
                    "--format=JobID",
                ],
            )
            .await?;
        Ok(ids(&stdout))
    }

    /// The allocation record of a job (`sacct -X`), `None` while accounting has none.
    pub async fn accounting(&self, id: &str) -> Result<Option<JobState>, String> {
        let stdout = self
            .checked(
                "sacct",
                &["-X", "-n", "-P", "-j", id, "--format=JobID,State,ExitCode"],
            )
            .await?;
        Ok(stdout.lines().find_map(|line| {
            let mut fields = line.trim().split('|');
            let (Some(job), Some(state), Some(exit)) =
                (fields.next(), fields.next(), fields.next())
            else {
                return None;
            };
            (job == id).then(|| JobState {
                state: first_word(state),
                exit: exit.trim().to_string(),
            })
        }))
    }

    /// `scontrol show job`, `None` when the controller no longer knows the job.
    pub async fn control(&self, id: &str) -> Result<Option<JobState>, String> {
        let output = self
            .call("scontrol", &["show", "job", id], &[], None)
            .await?;
        if !output.ok {
            if output.stderr.contains("Invalid job id") {
                return Ok(None);
            }
            return Err(format!("scontrol failed: {}", output.stderr));
        }
        let field = |key: &str| {
            output
                .stdout
                .split_whitespace()
                .find_map(|word| word.strip_prefix(key))
                .map(str::to_string)
        };
        Ok(field("JobState=").map(|state| JobState {
            state: first_word(&state),
            exit: field("ExitCode=").unwrap_or_else(|| "0:0".into()),
        }))
    }

    /// `scancel <id>`.
    pub async fn cancel(&self, id: &str) -> Result<(), String> {
        self.checked("scancel", &[id]).await.map(|_| ())
    }
}

fn first_word(text: &str) -> String {
    text.split_whitespace().next().unwrap_or("").to_string()
}

fn ids(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_states() {
        let state = |state: &str| JobState {
            state: state.into(),
            exit: "0:0".into(),
        };
        for terminal in [
            "COMPLETED",
            "CANCELLED",
            "FAILED",
            "TIMEOUT",
            "OUT_OF_MEMORY",
            "NODE_FAIL",
            "PREEMPTED",
            "BOOT_FAIL",
            "DEADLINE",
            "REVOKED",
        ] {
            assert!(state(terminal).is_terminal(), "{terminal}");
        }
        for active in [
            "PENDING",
            "RUNNING",
            "COMPLETING",
            "SUSPENDED",
            "CONFIGURING",
        ] {
            assert!(!state(active).is_terminal(), "{active}");
        }
        assert_eq!(first_word("CANCELLED by 1000"), "CANCELLED");
    }

    #[tokio::test]
    async fn sbatch_only_known_refusals_skip_reconciliation() {
        let dir = tempfile::tempdir().unwrap();
        let fake = super::super::fake::FakeSlurm::new(&dir.path().join("slurm"));
        let slurm = Slurm {
            path: Some(fake.path()),
            timeout: Duration::from_secs(5),
            user: "tester".into(),
        };
        let script = dir.path().join("job.sbatch");
        std::fs::write(&script, "#!/bin/bash\n#SBATCH --job-name=nd-1\n").unwrap();

        for (mode, expected_fragment) in [
            ("lose_prefixed", "Socket timed out on send/recv operation"),
            (
                "lose_header",
                "Header lengths are longer than data received",
            ),
            ("lose_auth", "Protocol authentication error"),
            (
                "lose_plugin_noise",
                "Socket timed out on send/recv operation",
            ),
        ] {
            fake.mode("sbatch", Some(mode));
            let err = slurm
                .sbatch(&script, "nd-1", dir.path(), &[])
                .await
                .unwrap_err();
            match err {
                SbatchError::Unknown(message) => {
                    assert!(
                        message.contains(expected_fragment),
                        "{mode}: expected Slurm message, got {message}"
                    );
                }
                other => panic!("{mode}: must reconcile, got {other:?}"),
            }
        }

        // Only complete Slurm refusal messages on the "Batch job submission failed:"
        // line count as immediate refusals; other stderr lines, truncated/modified
        // prefixes, and mixed refusal+unknown lines are reconciled.
        assert!(!is_sbatch_refusal(
            "site plugin: permission denied reading optional configuration\n\
             sbatch: error: Batch job submission failed: Socket timed out on send/recv operation"
        ));
        assert!(!is_sbatch_refusal(
            "sbatch: error: Batch job submission failed: Unable to allocate resources"
        ));
        assert!(!is_sbatch_refusal(
            "sbatch: error: Batch job submission failed: Requested time limit is invalid (unexpected trailing text)"
        ));
        assert!(!is_sbatch_refusal(
            "sbatch: error: Batch job submission failed: Invalid partition name specified\n\
             sbatch: error: Batch job submission failed: Socket timed out on send/recv operation"
        ));
        assert!(is_sbatch_refusal(
            "sbatch: error: Batch job submission failed: Job violates accounting/QOS policy (job submit limit, user's size and/or time limits)"
        ));
        assert!(is_sbatch_refusal(
            "sbatch: error: Batch job submission failed: Requested time limit is invalid (missing or exceeds some limit)"
        ));
        assert!(is_sbatch_refusal(
            "sbatch: error: Batch job submission failed: CPU count specification invalid\n\
             sbatch: error: Batch job submission failed: System submissions disabled"
        ));

        fake.mode("sbatch", Some("reject"));
        let err = slurm
            .sbatch(&script, "nd-1", dir.path(), &[])
            .await
            .unwrap_err();
        assert!(
            matches!(err, SbatchError::Rejected(_)),
            "partition rejection must remain Rejected, got {err:?}"
        );
    }

    #[tokio::test]
    async fn sbatch_passes_job_name_on_command_line_overriding_env() {
        let dir = tempfile::tempdir().unwrap();
        let fake = super::super::fake::FakeSlurm::new(&dir.path().join("slurm"));
        let slurm = Slurm {
            path: Some(fake.path()),
            timeout: Duration::from_secs(5),
            user: "tester".into(),
        };
        let script = dir.path().join("job.sbatch");
        std::fs::write(&script, "#!/bin/bash\n#SBATCH --job-name=nd-1\n").unwrap();

        let id = slurm
            .sbatch(
                &script,
                "nd-1",
                dir.path(),
                &[("SBATCH_JOB_NAME", "inherited")],
            )
            .await
            .unwrap();
        assert_eq!(fake.kept(&id, "name").trim(), "nd-1");
        assert_eq!(slurm.queued_named("nd-1").await.unwrap(), vec![id]);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn command_timeout_kills_wrapper_descendants() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let pid_file = dir.path().join("child.pid");
        let tmp_file = dir.path().join("child.pid.tmp");
        let wrapper = bin.join("sbatch");
        std::fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\nsleep 30 &\necho $! > {}\nmv {} {}\nwait\n",
                super::super::script::quote(&tmp_file.display().to_string()),
                super::super::script::quote(&tmp_file.display().to_string()),
                super::super::script::quote(&pid_file.display().to_string()),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let wait_dead = |pid: &str| {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            loop {
                match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
                    Ok(stat) => {
                        let state = stat
                            .rsplit_once(") ")
                            .and_then(|(_, rest)| rest.split_whitespace().next());
                        if state == Some("Z") {
                            return true;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => return true,
                    Err(_) => {}
                }
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        };

        // 1. Wait deterministically for the wrapper to spawn its child, then
        //    exercise KillGroup::kill_now (the timeout cleanup path) without
        //    depending on machine speed.
        let mut command = Command::new(&wrapper);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        let mut child = command.spawn().unwrap();
        let mut guard = KillGroup::new(&child);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let pid = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    break trimmed.to_string();
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "wrapper never recorded descendant pid"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        guard.kill_now(&mut child).await;
        assert!(
            wait_dead(&pid),
            "wrapper descendant pid {pid} survived KillGroup::kill_now"
        );

        // 2. Exercise Slurm::call running into its own timeout and reaping the
        //    wrapper's descendant process group.
        let _ = std::fs::remove_file(&pid_file);
        let mut paths = vec![bin];
        if let Some(path) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&path));
        }
        let path_env = std::env::join_paths(paths).unwrap();
        let timed_slurm = Slurm {
            path: Some(path_env.clone()),
            timeout: Duration::from_secs(2),
            user: "tester".into(),
        };
        let Err(err) = timed_slurm.call("sbatch", &[], &[], Some(dir.path())).await else {
            panic!("expected Slurm::call to time out");
        };
        assert!(err.contains("timed out"), "expected timeout error: {err}");
        let pid = std::fs::read_to_string(&pid_file)
            .expect("wrapper recorded descendant pid before 2s timeout")
            .trim()
            .to_string();
        assert!(!pid.is_empty());
        assert!(
            wait_dead(&pid),
            "wrapper descendant pid {pid} survived Slurm::call timeout"
        );

        // 3. Also exercise cancelling/dropping a running Slurm::call (e.g. on detach)
        //    after the wrapper has spawned its descendant.
        let _ = std::fs::remove_file(&pid_file);
        let slurm = Slurm {
            path: Some(path_env),
            timeout: Duration::from_secs(30),
            user: "tester".into(),
        };
        let work_dir = dir.path().to_path_buf();
        let call =
            tokio::spawn(async move { slurm.call("sbatch", &[], &[], Some(&work_dir)).await });
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let pid = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    break trimmed.to_string();
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "wrapper never recorded descendant pid on Slurm::call"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        call.abort();
        let _ = call.await;
        assert!(
            wait_dead(&pid),
            "wrapper descendant pid {pid} survived dropped Slurm::call"
        );
    }
}
