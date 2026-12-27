//! Shared child-process handling for the docker, apptainer and native runners.

use std::ffi::OsStr;
use std::io::{self, Read};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{oneshot, Semaphore};
use tokio_util::sync::CancellationToken;

use super::{RunContext, RunOutcome, RunnerEvent, StatusReporter};

/// Maximum bytes buffered for a single output line before flushing a bounded chunk.
pub(super) const MAX_LINE_BYTES: usize = 64 * 1024;

/// Size of each read chunk when streaming process or log-file output.
pub(super) const READ_CHUNK_BYTES: usize = 8 * 1024;

/// How long removing a container may take; shutdown waits 30 s for its jobs.
pub const REMOVAL: Duration = Duration::from_secs(20);

/// Persists and clears exact container names that were not yet present when
/// cancellation checked Docker, so a restart can clean up a late arrival.
pub trait LateContainerCleanup: std::fmt::Debug + Send + Sync {
    /// Durably records `name` before the cancelled job becomes terminal.
    fn record(&self, name: &str) -> io::Result<()>;
    /// Removes `name` once background cleanup confirms it is gone or its
    /// observation window has completed.
    fn clear(&self, name: &str);
}

/// How a running process is stopped on cancellation.
#[derive(Debug, Clone)]
pub enum KillStrategy {
    /// Kill the child process.
    KillChild,
    /// Let Apptainer end the container, so that it also unmounts the image.
    Apptainer,
    /// Kill the child process, `docker run`, and then remove its container,
    /// which would outlive it. The container is also removed when `docker run`
    /// fails by itself.
    RemoveContainer {
        /// Name of the container.
        name: String,
        /// How long that may take.
        limit: Duration,
        /// Optional durable store for late-arrival cleanup across restarts.
        late: Option<Arc<dyn LateContainerCleanup>>,
        /// Stops retries when the server shuts down.
        stop: CancellationToken,
    },
}

/// How long Apptainer may take to end after each of the two ways to ask it.
#[cfg(target_os = "linux")]
const APPTAINER_END: Duration = Duration::from_secs(3);

#[cfg(unix)]
fn raw_pid(pid: u32) -> Option<rustix::process::Pid> {
    rustix::process::Pid::from_raw(i32::try_from(pid).ok()?)
}

/// Spawns `program args…` with piped stdout and stderr, reports the job
/// running once spawned, forwards every line, and resolves when the process
/// exits or is cancelled.
pub async fn run_process(
    program: &str,
    args: &[String],
    context: RunContext,
    kill: KillStrategy,
) -> io::Result<RunOutcome> {
    let RunContext {
        lines,
        status,
        cancel,
        ..
    } = context;
    let send = move |line| lines.send(line).is_ok();
    run_with(program, args, &[], send, status, cancel, kill).await
}

/// [`run_process`] that calls `line` for every line, until it returns `false`.
/// Nothing is queued: a program that prints faster than that has to wait.
pub async fn run_with(
    program: &str,
    args: &[String],
    env: &[(&str, &OsStr)],
    line: impl Fn(String) -> bool + Clone + Send + 'static,
    status: Arc<dyn StatusReporter>,
    cancel: CancellationToken,
    kill: KillStrategy,
) -> io::Result<RunOutcome> {
    if cancel.is_cancelled() {
        return Ok(RunOutcome::Cancelled);
    }
    let mut command = Command::new(program);
    command.args(args);
    for (key, value) in env {
        command.env(key, value);
    }
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    command.kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| {
        io::Error::new(error.kind(), format!("could not start {program}: {error}"))
    })?;
    if let Err(error) = status.report(RunnerEvent::Running { state: None }) {
        tracing::error!(%error, "could not persist the running state");
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_task = tokio::spawn(forward_lines(stdout, line.clone()));
    let stderr_task = tokio::spawn(forward_lines(stderr, line));
    let mut forwarders = Forwarders(vec![stdout_task, stderr_task]);

    let mut cancelled = false;
    let status = tokio::select! {
        status = child.wait() => status?,
        _ = cancel.cancelled() => {
            cancelled = true;
            #[cfg(target_os = "linux")]
            if matches!(kill, KillStrategy::Apptainer) {
                if let Some(pid) = child.id().and_then(raw_pid) {
                    // Keep `child` unreaped so `pid` stays reserved until the
                    // group SIGKILL below stops any surviving `unsquashfs`.
                    end_apptainer(pid).await;
                }
            }
            #[cfg(unix)]
            let pgid = child.id().and_then(raw_pid);
            #[cfg(unix)]
            if let Some(pgid) = pgid {
                if rustix::process::kill_process_group(pgid, rustix::process::Signal::KILL).is_err() {
                    let _ = child.start_kill();
                }
            }
            #[cfg(not(unix))]
            child.start_kill()?;
            let status = child.wait().await?;
            #[cfg(unix)]
            if matches!(kill, KillStrategy::Apptainer) {
                if let Some(pgid) = pgid {
                    wait_group_gone(pgid).await;
                }
            }
            status
        }
    };
    // Only now: `docker run` could otherwise still start the container. It can
    // also end by itself and leave it running, when it loses touch with Docker.
    let mut unconfirmed: Option<String> = None;
    if let KillStrategy::RemoveContainer {
        name,
        limit,
        late,
        stop,
    } = kill
    {
        if cancelled || !status.success() {
            let removed = remove_container(program, &name, limit).await;
            // An unavailable daemon also leaves an in-flight create unresolved.
            // Save the watch before a cancelled job can become terminal.
            // Cancellation can arrive during removal after child.wait() won.
            let watch = cancel.is_cancelled() && !matches!(removed, Ok(true));
            if watch {
                if let Some(late) = &late {
                    if let Err(error) = late.record(&name) {
                        unconfirmed = Some(format!("could not save cleanup for {name}: {error}"));
                    }
                }
            }
            if watch || removed.is_err() {
                tokio::spawn(remove_late_container(
                    program.to_string(),
                    name,
                    if watch { late } else { None },
                    stop,
                ));
            }
            if let Err(error) = removed {
                unconfirmed = Some(error.to_string());
            }
        }
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    for mut task in forwarders.0.drain(..) {
        if tokio::time::timeout_at(deadline, &mut task).await.is_err() {
            task.abort();
        }
    }
    if let Some(reason) = unconfirmed {
        return Ok(RunOutcome::TerminationUnconfirmed(reason));
    }
    if cancelled {
        return Ok(RunOutcome::Cancelled);
    }
    Ok(RunOutcome::Exited(exit_code(status)))
}

/// Ends `apptainer exec` in a way that lets it unmount its image. The program
/// that serves the mount, `squashfuse_ll`, has a process group of its own: a
/// kill of the job's group misses it and stops Apptainer before it can end it.
/// Waits with `WNOWAIT` so `pid` stays unreaped until the caller kills the
/// remaining process group (stopping any surviving `unsquashfs`).
#[cfg(target_os = "linux")]
async fn end_apptainer(pid: rustix::process::Pid) {
    use rustix::process::{kill_process, waitid, Signal, WaitId, WaitIdOptions};

    let _ = kill_process(pid, Signal::TERM);
    let mut waited = tokio::task::spawn_blocking(move || {
        while let Err(rustix::io::Errno::INTR) = waitid(
            WaitId::Pid(pid),
            WaitIdOptions::EXITED | WaitIdOptions::NOWAIT,
        ) {}
    });
    if tokio::time::timeout(APPTAINER_END, &mut waited)
        .await
        .is_ok()
    {
        return;
    }
    // Apptainer ignores the request while it starts, and the tool may ignore it
    // too. Without its first process the container is gone.
    for first in first_processes(pid.as_raw_nonzero().get() as u32) {
        if let Some(first) = raw_pid(first) {
            let _ = kill_process(first, Signal::KILL);
        }
    }
    let _ = tokio::time::timeout(APPTAINER_END, waited).await;
}

/// Waits briefly until signal 0 to `pgid` fails (the killed group has exited),
/// logging a warning if anything still lives past the deadline.
#[cfg(unix)]
async fn wait_group_gone(pgid: rustix::process::Pid) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while rustix::process::test_kill_process_group(pgid).is_ok() {
        if tokio::time::Instant::now() >= deadline {
            tracing::warn!(
                pgid = pgid.as_raw_nonzero().get(),
                "process group still alive after SIGKILL"
            );
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The children of `leader` in its own process group.
#[cfg(target_os = "linux")]
fn first_processes(leader: u32) -> Vec<u32> {
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let leader = leader.to_string();
    processes
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
        .filter(|pid: &u32| {
            // `pid (name) state parent group …`, where the name can hold anything.
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            let fields = stat.rsplit_once(") ").map_or("", |(_, fields)| fields);
            let mut fields = fields.split_whitespace().skip(1);
            fields.next() == Some(&leader) && fields.next() == Some(&leader)
        })
        .collect()
}

struct Forwarders(Vec<tokio::task::JoinHandle<()>>);

impl Drop for Forwarders {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

fn exit_code(status: std::process::ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    -1
}

/// `text` without terminal codes such as colours, which Apptainer prints into
/// a pipe too.
pub(super) fn plain(text: &str) -> String {
    let mut parts = text.split("\x1b[");
    let mut plain = parts.next().unwrap_or_default().to_string();
    for part in parts {
        let code = part.find(|end: char| ('@'..='~').contains(&end));
        plain.push_str(code.map_or("", |end| &part[end + 1..]));
    }
    plain
}

/// Splits raw bytes into plain, lossy UTF-8 lines on `\n` and `\r`, capping
/// unterminated lines at `max_bytes` so neither huge lines nor invalid UTF-8
/// can exhaust memory or end reading.
pub(super) struct LineSplitter {
    partial: Vec<u8>,
    max_bytes: usize,
}

impl LineSplitter {
    pub(super) fn new(max_bytes: usize) -> Self {
        Self {
            partial: Vec::new(),
            max_bytes: max_bytes.max(4),
        }
    }

    pub(super) fn push(&mut self, mut bytes: &[u8], mut emit: impl FnMut(String) -> bool) -> bool {
        while !bytes.is_empty() {
            let room = self.max_bytes.saturating_sub(self.partial.len());
            if let Some(pos) = bytes.iter().position(|&b| b == b'\n' || b == b'\r') {
                if pos <= room {
                    self.partial.extend_from_slice(&bytes[..pos]);
                    if !self.emit_partial(&mut emit) {
                        return false;
                    }
                    bytes = &bytes[pos + 1..];
                    continue;
                }
            } else if bytes.len() < room {
                self.partial.extend_from_slice(bytes);
                return true;
            }
            self.partial.extend_from_slice(&bytes[..room]);
            bytes = &bytes[room..];
            if !self.flush_bounded(&mut emit) {
                return false;
            }
        }
        true
    }

    pub(super) fn finish(&mut self, mut emit: impl FnMut(String) -> bool) -> bool {
        self.emit_partial(&mut emit)
    }

    fn emit_partial(&mut self, emit: &mut impl FnMut(String) -> bool) -> bool {
        if self.partial.is_empty() {
            return true;
        }
        let ok = {
            let text = String::from_utf8_lossy(&self.partial);
            let cleaned;
            let plain_text = if text.contains('\x1b') {
                cleaned = plain(&text);
                cleaned.as_str()
            } else {
                text.as_ref()
            };
            let trimmed = plain_text.trim_end();
            trimmed.is_empty() || emit(trimmed.to_string())
        };
        self.partial.clear();
        if self.partial.capacity() > 4096 {
            self.partial.shrink_to(4096);
        }
        ok
    }

    fn flush_bounded(&mut self, emit: &mut impl FnMut(String) -> bool) -> bool {
        // Keep an incomplete UTF-8 character at the cut for the next chunk.
        let len = self.partial.len();
        let cut = (len.saturating_sub(3)..len)
            .find(|&start| {
                matches!(
                    std::str::from_utf8(&self.partial[start..]),
                    Err(error) if error.valid_up_to() == 0 && error.error_len().is_none()
                )
            })
            .filter(|&cut| cut > 0)
            .unwrap_or(len);
        let tail = self.partial.split_off(cut);
        let ok = self.emit_partial(emit);
        self.partial = tail;
        ok
    }
}

async fn forward_lines<R: AsyncRead + Unpin>(
    reader: Option<R>,
    mut sink: impl FnMut(String) -> bool,
) {
    let Some(mut reader) = reader else {
        return;
    };
    let mut splitter = LineSplitter::new(MAX_LINE_BYTES);
    let mut buf = [0u8; READ_CHUNK_BYTES];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => {
                splitter.finish(&mut sink);
                return;
            }
            Ok(read) => {
                if !splitter.push(&buf[..read], &mut sink) {
                    return;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        }
    }
}

/// Stop surviving containers before recovering interrupted records. Native process
/// trees cannot be safely identified after restart without an external supervisor.
pub fn reconcile(kind: crate::config::RunnerKind, id: &str) -> io::Result<()> {
    match kind {
        crate::config::RunnerKind::Simulate => Ok(()),
        crate::config::RunnerKind::Slurm => Err(io::Error::other("an unfinished Slurm job requires --runner slurm to re-attach")),
        crate::config::RunnerKind::Docker => {
            remove_container_blocking("docker", &super::docker::container_name(id), REMOVAL)
                .map(|_| ())
        }
        _ => Err(io::Error::other("interrupted native/apptainer process requires operator termination before recovery; use the Docker runner for managed crash recovery")),
    }
}

/// Removes a container that Docker was still creating when its `docker run` was
/// killed, or one that runs on while Docker does not answer. Nothing starts the
/// first any more, so its job does not wait for it. On a busy host it appeared
/// after up to 6 s. No job starts before Docker answers, and the second is gone
/// a few seconds later. It stops asking once a minute has passed with answers.
pub(super) async fn remove_late_container(
    docker: String,
    name: String,
    late: Option<Arc<dyn LateContainerCleanup>>,
    stop: CancellationToken,
) {
    /// Docker can stay away for long, and many jobs can fail meanwhile.
    static ONE_AT_A_TIME: Semaphore = Semaphore::const_new(1);
    let mut found = false;
    let base_pause = Duration::from_secs(1);
    let max_pause = Duration::from_secs(32);
    let mut pause = base_pause;
    let mut confirmations = 0u8;
    while pause <= max_pause || (found && confirmations < 4) {
        let wait = if pause <= max_pause {
            pause
        } else {
            confirmations += 1;
            Duration::from_millis(200)
        };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = stop.cancelled() => return,
        }
        let _turn = tokio::select! {
            permit = ONE_AT_A_TIME.acquire() => permit,
            _ = stop.cancelled() => return,
        };
        let (docker, name_arg, stop_check) = (docker.clone(), name.clone(), stop.clone());
        // Closed when the server ends and drops this task. It then ends the
        // command and does not wait for Docker.
        let (server, _running) = oneshot::channel::<()>();
        let asked = tokio::task::spawn_blocking(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            remove_if_listed(&docker, &name_arg, deadline, &|| {
                server.is_closed() || stop_check.is_cancelled()
            })
        });
        let outcome = tokio::select! {
            res = asked => res,
            _ = stop.cancelled() => return,
        };
        match outcome {
            Ok(Ok(false)) if found => {
                if let Some(late) = &late {
                    late.clear(&name);
                }
                return;
            }
            Ok(Ok(listed)) => {
                found = listed;
                pause = pause.saturating_mul(2);
            }
            Ok(Err(error)) if error.kind() == io::ErrorKind::NotFound => return,
            // The next one would get no answer either.
            _ => {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(3)) => {}
                    _ = stop.cancelled() => return,
                }
                pause = base_pause;
            }
        }
    }
    if !found {
        if let Some(late) = &late {
            late.clear(&name);
        }
    }
}

async fn remove_container(docker: &str, name: &str, limit: Duration) -> io::Result<bool> {
    let (docker, name) = (docker.to_string(), name.to_string());
    tokio::task::spawn_blocking(move || remove_container_blocking(&docker, &name, limit))
        .await
        .map_err(io::Error::other)?
}

/// Removes the container `name`, returns once `docker` no longer lists it, and
/// says whether it was there. Asks again after an error, for `limit` at most.
pub(super) fn remove_container_blocking(
    docker: &str,
    name: &str,
    limit: Duration,
) -> io::Result<bool> {
    let deadline = Instant::now() + limit;
    let mut found = false;
    loop {
        match remove_if_listed(docker, name, deadline, &|| false) {
            Ok(true) => found = true,
            Ok(false) => return Ok(found),
            // There is no such command: asking again does not help.
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(error),
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            return Err(io::Error::other(format!(
                "Docker did not confirm that the container {name} is gone"
            )));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Removes the container `name` if `docker` lists it, and says whether it did.
/// Only a later call shows whether the removal worked. Gives up at the
/// `deadline` or once `stop` says so.
fn remove_if_listed(
    docker: &str,
    name: &str,
    deadline: Instant,
    stop: &dyn Fn() -> bool,
) -> io::Result<bool> {
    let filter = format!("name=^{name}$");
    // Without a format, the user's Docker settings choose what is printed.
    let list = [
        "container",
        "ls",
        "--all",
        "--filter",
        &filter,
        "--format",
        "{{.Names}}",
    ];
    let output = bounded_command(docker, &list, deadline, stop)?;
    if !output.status.success() {
        return Err(io::Error::other("Docker does not list its containers"));
    }
    let names = String::from_utf8_lossy(&output.stdout);
    let listed = names.lines().any(|line| line == name);
    if listed {
        // As `docker run --rm` does, with the volumes that have no name.
        let _ = bounded_command(
            docker,
            &["rm", "--force", "--volumes", name],
            deadline,
            stop,
        );
    }
    Ok(listed)
}

fn bounded_command(
    program: &str,
    args: &[&str],
    deadline: Instant,
    stop: &dyn Fn() -> bool,
) -> io::Result<std::process::Output> {
    let expired = || Instant::now() >= deadline || stop();
    let timed_out = || io::Error::new(io::ErrorKind::TimedOut, "container cleanup timed out");
    if expired() {
        return Err(timed_out());
    }
    let mut child = std::process::Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    // Read elsewhere: a process that the command starts and leaves behind can
    // keep the output open for longer than the deadline.
    let (read, output) = std::sync::mpsc::channel();
    if let Some(mut stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            read.send(stdout.read_to_end(&mut bytes).map(|_| bytes))
        });
    }
    loop {
        if let Some(status) = child.try_wait()? {
            if let Ok(stdout) = output.try_recv() {
                return Ok(std::process::Output {
                    status,
                    stdout: stdout?,
                    stderr: Vec::new(),
                });
            }
        }
        if expired() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(timed_out());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::super::LineSink;
    use super::*;
    use std::collections::HashSet;

    struct Ignore;

    impl super::super::StatusReporter for Ignore {
        fn report(&self, _event: RunnerEvent) -> io::Result<()> {
            Ok(())
        }
    }

    fn context(sink: LineSink, cancel: CancellationToken) -> RunContext {
        RunContext {
            lines: sink,
            status: std::sync::Arc::new(Ignore),
            cancel,
            detach: CancellationToken::new(),
        }
    }

    #[tokio::test]
    async fn cancellation_stops_descendants_before_returning() {
        let (sink, mut lines) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let task = tokio::spawn(async move {
            run_process(
                "sh",
                &["-c".into(), "sleep 60 & echo $!; wait".into()],
                context(sink, task_cancel),
                KillStrategy::KillChild,
            )
            .await
        });
        let pid = lines.recv().await.unwrap();
        cancel.cancel();
        let outcome = tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(outcome, RunOutcome::Cancelled);
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            let mut fields = stat.split_once(") ").unwrap().1.split_whitespace();
            let state = fields.next().unwrap();
            let flags = fields.nth(5).unwrap().parse::<u64>().unwrap();
            // Linux do_exit closes the pipes before exit_notify marks the task as a zombie.
            const PF_EXITING: u64 = 0x4;
            assert!(
                state == "Z" || flags & PF_EXITING != 0,
                "descendant still live: {stat}"
            );
        }
    }

    /// `script` stands in for Apptainer and removes the file `$0`, its mount,
    /// when it can end by itself.
    async fn left_behind_by_cancelled_apptainer(script: &str) -> bool {
        let dir = tempfile::tempdir().unwrap();
        let mount = dir.path().join("mount");
        std::fs::write(&mount, "").unwrap();
        let (sink, mut lines) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let context = context(sink, cancel.clone());
        let args = ["-c".into(), script.into(), mount.display().to_string()];
        let task = tokio::spawn(async move {
            run_process("sh", &args, context, KillStrategy::Apptainer).await
        });
        assert_eq!(lines.recv().await.unwrap(), "ready");
        cancel.cancel();
        let outcome = tokio::time::timeout(4 * APPTAINER_END, task).await;
        assert_eq!(outcome.unwrap().unwrap().unwrap(), RunOutcome::Cancelled);
        mount.exists()
    }

    #[tokio::test]
    async fn a_cancelled_apptainer_can_unmount_its_image() {
        let (asked, stubborn, stuck) = tokio::join!(
            left_behind_by_cancelled_apptainer(
                r#"trap 'rm "$0"; exit 143' TERM; echo ready; while :; do sleep 0.1; done"#
            ),
            left_behind_by_cancelled_apptainer(r#"trap '' TERM; echo ready; sleep 60; rm "$0""#),
            left_behind_by_cancelled_apptainer(
                r#"trap '' TERM; echo ready; while :; do sleep 60; done"#
            ),
        );
        assert!(!asked, "Apptainer ends when it is asked to");
        assert!(
            !stubborn,
            "Apptainer ends after the container's first process"
        );
        assert!(stuck, "an Apptainer that does not end is killed");
    }

    #[tokio::test]
    async fn cancelling_apptainer_during_unpacking_kills_surviving_child() {
        // Mirrors outer `apptainer` dying immediately on SIGTERM during
        // `convertImage` while its wrapped `unsquashfs` stays alive in the
        // same process group.
        let (sink, mut lines) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let task = tokio::spawn(async move {
            run_process(
                "sh",
                &[
                    "-c".into(),
                    "sh -c 'trap \"\" TERM; echo $$; sleep 60' & wait".into(),
                ],
                context(sink, task_cancel),
                KillStrategy::Apptainer,
            )
            .await
        });
        let child_pid = lines.recv().await.unwrap();
        cancel.cancel();
        let outcome = tokio::time::timeout(4 * APPTAINER_END, task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(outcome, RunOutcome::Cancelled);
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{child_pid}/stat")) {
            let mut fields = stat.rsplit_once(") ").unwrap().1.split_whitespace();
            let state = fields.next().unwrap();
            assert!(
                matches!(state, "Z" | "X"),
                "child survived Apptainer cancellation: {stat}"
            );
        }
    }

    /// Docker with a file for each container, all named after what they do:
    /// `running` runs, `downloading` waits for its image, `late` is created
    /// half a second after `run` was asked, which `created` shows, `busy` is
    /// removed at the second try, `lost` runs on when `run` loses touch with
    /// Docker, with `down` nothing gets an answer, which `unanswered` lists, and
    /// with `hangs` or `held` the answer never ends, as `asking` shows: the
    /// command goes on, or a process that it left behind keeps its output open.
    const DOCKER: &str = r#"#!/bin/sh
cd "$(dirname "$0")"
case "$1" in
  run)
    case "$2" in
      late) setsid sh -c 'echo asked; sleep 0.5; : > late; : > created' ;;
      downloading) echo asked ;;
      lost) : > lost; exit 125 ;;
      *) : > "$2"; echo asked ;;
    esac
    exec sleep 60 ;;
  container)
    [ ! -e hangs ] || { echo $$ > pid; mv pid asking; exec sleep 60; }
    [ ! -e held ] || { sleep 10 & echo $$ > pid; mv pid asking; exit; }
    [ ! -e down ] || { echo "$5" >> unanswered; exit 1; }
    name=${5#name=^}; name=${name%$}
    # Without a format, as with one of the user's own that leaves the name out.
    [ "$6 $7" = '--format {{.Names}}' ] || { echo '7f0c Up 5 seconds'; exit; }
    [ ! -e "$name" ] || echo "$name" ;;
  rm)
    [ "$4" != busy ] || [ -e tried ] || { : > tried; exit 1; }
    rm "$4" ;;
  *) exit 1 ;;
esac
"#;

    fn docker(dir: &std::path::Path) -> String {
        let (script, docker) = (dir.join("script"), dir.join("docker"));
        std::fs::write(&script, DOCKER).unwrap();
        // Not written here: a command that another test starts at that moment
        // would hold the file open, and it could not run ("text file busy").
        let installed = std::process::Command::new("install")
            .args(["-m", "755"])
            .args([&script, &docker])
            .status();
        assert!(installed.unwrap().success());
        docker.display().to_string()
    }

    /// Runs the container `name` and, but for `lost`, cancels it once Docker was
    /// asked for it.
    async fn ended(docker: String, name: &'static str, limit: Duration) -> io::Result<RunOutcome> {
        let (sink, mut lines) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let context = context(sink, cancel.clone());
        let task = tokio::spawn(async move {
            let args = ["run".to_string(), name.to_string()];
            let name = name.to_string();
            let kill = KillStrategy::RemoveContainer {
                name,
                limit,
                late: None,
                stop: CancellationToken::new(),
            };
            run_process(&docker, &args, context, kill).await
        });
        if name != "lost" {
            lines.recv().await.unwrap();
            cancel.cancel();
        }
        let done = tokio::time::timeout(Duration::from_secs(30), task).await;
        done.unwrap().unwrap()
    }

    #[tokio::test]
    async fn a_job_is_cancelled_whether_or_not_docker_had_created_its_container() {
        for name in ["running", "busy", "downloading"] {
            let dir = tempfile::tempdir().unwrap();
            let outcome = ended(docker(dir.path()), name, REMOVAL).await;
            assert_eq!(outcome.unwrap(), RunOutcome::Cancelled, "{name}");
            assert!(!dir.path().join(name).exists(), "{name} is left behind");
        }
    }

    #[tokio::test]
    async fn a_container_that_docker_creates_after_the_cancellation_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = ended(docker(dir.path()), "late", REMOVAL).await;
        assert_eq!(outcome.unwrap(), RunOutcome::Cancelled);
        let removed = async {
            while !dir.path().join("created").exists() || dir.path().join("late").exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(30), removed)
            .await
            .expect("the late container is left behind");
    }

    #[tokio::test]
    async fn a_container_that_outlives_docker_run_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = ended(docker(dir.path()), "lost", REMOVAL).await;
        assert_eq!(outcome.unwrap(), RunOutcome::Exited(125));
        assert!(!dir.path().join("lost").exists());
    }

    #[tokio::test]
    async fn a_container_that_may_still_run_is_an_error_until_docker_answers() {
        for name in ["running", "lost"] {
            let dir = tempfile::tempdir().unwrap();
            let (container, down) = (dir.path().join(name), dir.path().join("down"));
            std::fs::write(&down, "").unwrap();
            let limit = Duration::from_millis(500);
            let outcome = ended(docker(dir.path()), name, limit).await.unwrap();
            let RunOutcome::TerminationUnconfirmed(error) = outcome else {
                panic!("expected TerminationUnconfirmed for {name}, got {outcome:?}");
            };
            assert!(error.contains("did not confirm"), "{error}");
            assert!(container.exists());
            std::fs::remove_file(down).unwrap();
            let removed = async {
                while container.exists() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            let removed = tokio::time::timeout(Duration::from_secs(30), removed).await;
            removed.expect("the container is left behind");
        }
    }

    #[tokio::test]
    async fn docker_is_asked_sparingly_until_it_answers() {
        let dir = tempfile::tempdir().unwrap();
        let docker = docker(dir.path());
        // The first removal of `busy` fails.
        let names = (1..20).map(|job| job.to_string());
        let names: Vec<String> = names.chain(["busy".to_string()]).collect();
        std::fs::write(dir.path().join("down"), "").unwrap();
        for name in &names {
            std::fs::write(dir.path().join(name), "").unwrap();
            tokio::spawn(remove_late_container(
                docker.clone(),
                name.clone(),
                None,
                CancellationToken::new(),
            ));
        }
        let asked = || std::fs::read_to_string(dir.path().join("unanswered")).unwrap_or_default();
        // Then the first try got no answer, and its container has to wait.
        let second = async {
            while asked().lines().collect::<HashSet<_>>().len() < 2 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let second = tokio::time::timeout(Duration::from_secs(30), second).await;
        second.expect("Docker is not asked for a second container");
        tokio::time::sleep(Duration::from_secs(1)).await;
        let times = asked().lines().count();
        assert!(times <= 3, "asked {times} times");
        std::fs::remove_file(dir.path().join("down")).unwrap();
        let removed = async {
            while names.iter().any(|name| dir.path().join(name).exists()) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let removed = tokio::time::timeout(Duration::from_secs(30), removed).await;
        removed.expect("a container is left behind");
    }

    #[test]
    fn the_end_of_the_server_ends_a_question_to_a_docker_that_hangs() {
        for state in ["hangs", "held"] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(state), "").unwrap();
            let docker = docker(dir.path());
            let server = tokio::runtime::Runtime::new().unwrap();
            server.spawn(remove_late_container(
                docker,
                "running".to_string(),
                None,
                CancellationToken::new(),
            ));
            let start = Instant::now();
            let pid = loop {
                if let Ok(pid) = std::fs::read_to_string(dir.path().join("asking")) {
                    break pid;
                }
                assert!(start.elapsed().as_secs() < 30, "Docker is not asked");
                std::thread::sleep(Duration::from_millis(20));
            };
            let start = Instant::now();
            drop(server);
            let took = start.elapsed();
            assert!(took.as_secs() < 3, "{state}: {took:?}");
            let command = std::path::Path::new("/proc").join(pid.trim());
            assert!(!command.exists(), "{state}: the command goes on");
        }
    }

    #[tokio::test]
    async fn a_job_cancelled_before_spawn_never_starts_or_reports_running() {
        struct RejectRunning;
        impl StatusReporter for RejectRunning {
            fn report(&self, event: RunnerEvent) -> io::Result<()> {
                panic!("unexpected status report: {event:?}");
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("started");
        let cancel = CancellationToken::new();
        cancel.cancel();
        let args = vec!["-c".into(), format!("touch '{}'", marker.display())];
        let outcome = run_with(
            "sh",
            &args,
            &[],
            |_| true,
            Arc::new(RejectRunning),
            cancel,
            KillStrategy::KillChild,
        )
        .await
        .unwrap();
        assert_eq!(outcome, RunOutcome::Cancelled);
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn non_utf8_output_keeps_reading_and_does_not_close_the_pipe() {
        let (sink, mut lines) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        // Print valid text, invalid UTF-8 bytes, then >128 KiB of valid lines (enough to
        // fill the OS pipe buffer and trigger SIGPIPE if the reader exited on invalid UTF-8).
        let script = r#"
printf 'before\n'
printf 'bad \377\376 bytes\n'
i=0
while [ "$i" -lt 2000 ]; do
  printf 'after-line-%04d-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n' "$i"
  i=$((i + 1))
done
printf 'ERROR: final real error\n'
"#;
        let reader = tokio::spawn(async move {
            let mut received = Vec::new();
            while let Some(line) = lines.recv().await {
                received.push(line);
            }
            received
        });
        let outcome = run_process(
            "sh",
            &["-c".into(), script.into()],
            context(sink, cancel),
            KillStrategy::KillChild,
        )
        .await
        .unwrap();
        assert_eq!(outcome, RunOutcome::Exited(0));
        let received = reader.await.unwrap();
        assert_eq!(received.first().map(String::as_str), Some("before"));
        assert!(
            received.iter().any(|l| l.contains('\u{FFFD}')),
            "invalid UTF-8 line missing: {:?}",
            &received[..received.len().min(5)]
        );
        assert_eq!(
            received.last().map(String::as_str),
            Some("ERROR: final real error")
        );
        assert!(received.len() >= 2003, "got only {} lines", received.len());
    }

    #[tokio::test]
    async fn unterminated_long_line_is_bounded_and_progress_and_ansi_keep_working() {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"\x1b[32mprogress 10%\x1b[0m\r\x1b[33mprogress 20%\x1b[0m\n");
        // Put a 4-byte UTF-8 character straddling the 64 KiB boundary inside a 200 KiB line.
        payload.extend(std::iter::repeat_n(b'a', MAX_LINE_BYTES - 2));
        payload.extend_from_slice("🧠".as_bytes());
        payload.extend(std::iter::repeat_n(b'a', 200 * 1024 - MAX_LINE_BYTES));
        payload.extend_from_slice(b"\nafter-long\n");

        let mut received = Vec::new();
        forward_lines(Some(std::io::Cursor::new(payload)), |line| {
            received.push(line);
            true
        })
        .await;
        assert_eq!(received[0], "progress 10%");
        assert_eq!(received[1], "progress 20%");
        assert_eq!(received.last().map(String::as_str), Some("after-long"));
        let max_len = received.iter().map(String::len).max().unwrap_or(0);
        assert!(
            max_len <= MAX_LINE_BYTES,
            "single unterminated line was buffered to {max_len} bytes (> 64 KiB)"
        );
        let body: String = received[2..received.len() - 1].concat();
        assert!(
            body.contains('🧠'),
            "UTF-8 character was split at 64 KiB cut"
        );
        assert!(
            !body.contains('\u{FFFD}'),
            "spurious replacement char at cut"
        );
        assert_eq!(body.len(), 200 * 1024 + 2);
    }
}
