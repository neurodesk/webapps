//! `apptainer exec` runner.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::cuda_cache;
use super::process::{run_with, KillStrategy};
use super::{RunContext, RunFuture, RunOutcome, RunRequest, Runner, RunnerEvent, StatusReporter};
use crate::config::{RunnerKind, ServeConfig};
use crate::detect;
use crate::examples;
use crate::tools::ToolPaths;

/// Runs the tool inside a `.simg` image with apptainer.
#[derive(Debug, Clone)]
pub struct ApptainerRunner {
    /// Path to the image.
    pub image: PathBuf,
    /// Optional measured peak including staging.
    pub unpack_bytes: Option<NonZeroU64>,
    /// Server data directory, holding the per-image CUDA JIT cache.
    pub data_dir: PathBuf,
}

/// Builds the `apptainer` arguments for a request.
pub fn apptainer_args(image: &Path, request: &RunRequest, cache: Option<&Path>) -> Vec<String> {
    exec_args(image, request.gpu, &request.job_dir, &request.argv, cache)
}

fn exec_args(
    image: &Path,
    gpu: bool,
    job_dir: &Path,
    argv: &[String],
    cache: Option<&Path>,
) -> Vec<String> {
    let mut args = vec!["exec".to_string(), "--containall".to_string()];
    if gpu {
        args.push("--nv".to_string());
    }
    args.push("-B".to_string());
    args.push(format!("{}:/job", job_dir.display()));
    if let Some(cache_dir) = cache.filter(|_| gpu) {
        args.extend(cuda_cache::mount_args("-B", cache_dir));
    }
    args.push(image.display().to_string());
    args.extend(argv.iter().cloned());
    args
}

/// Peak space in `APPTAINER_TMPDIR` relative to the `.simg` file size (~1x
/// staging copy `archive-*` plus ~2-3x unpacked rootfs).
pub(super) const UNPACK_SPACE_FACTOR: u64 = 4;

/// Operator-supplied estimate for the selected image.
pub const UNPACK_BYTES_ENV: &str = "NEURODESK_APPTAINER_UNPACK_BYTES";

fn configure_child(command: &mut tokio::process::Command, scratch: Option<&Path>) {
    command.env_remove(UNPACK_BYTES_ENV);
    // Quiet modes suppress the conversion notice. Debug levels change log prefixes.
    for prefix in ["APPTAINER", "SINGULARITY"] {
        for key in ["SILENT", "QUIET", "DEBUG", "VERBOSE", "MESSAGELEVEL"] {
            command.env_remove(format!("{prefix}_{key}"));
        }
        if let Some(dir) = scratch {
            command.env(format!("{prefix}_TMPDIR"), dir);
        }
    }
}

/// Line Apptainer logs (at default `INFO` level) right before unpacking a SIF.
pub(super) const UNPACKING_MARKER: &str = "Converting SIF file to temporary sandbox";

/// Whether `line` is one of Apptainer's own log lines at `level` (for example
/// `INFO:    ...` or `FATAL:   ...`) containing `needle`.
fn is_apptainer_line(line: &str, level: &str, needle: &str) -> bool {
    line.strip_prefix(level)
        .and_then(|rest| rest.strip_prefix(':'))
        .is_some_and(|rest| rest.starts_with(char::is_whitespace) && rest.contains(needle))
}

/// Apptainer announces a SIF extraction before it attempts to unpack it.
pub(super) fn starts_unpacking(line: &str) -> bool {
    is_apptainer_line(line, "INFO", UNPACKING_MARKER)
}

/// Whether Apptainer starts containers with the flags of a job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Start {
    /// It does.
    Works,
    /// It unpacks the image on every start (slow, valid when enough space is
    /// free). `confirmed` is `false` on timeout.
    Unpacks {
        /// Plain-word warning naming folder, space estimate and remedy.
        warning: String,
        /// Whether `true` finished within the limit.
        confirmed: bool,
    },
    /// It tried to unpack into a folder with too little free space; jobs are
    /// refused while space stays too low.
    NoSpace(String),
    /// It reported this error, so every job fails.
    Fails(String),
    /// The check did not finish within this time; jobs are tried.
    Unknown(Duration),
}

/// What to do when [`Start::Fails`] for a general container creation error.
pub const START_FIX: &str = "run the server where Apptainer may create isolated containers, which \
     is often not allowed inside another container, or use --runner docker";

/// What to do when Apptainer unpacks without enough space or hits ENOSPC.
pub const UNPACK_FIX: &str = "install squashfuse (with a setuid Apptainer installation also set \
     APPTAINER_USERNS=1), or point APPTAINER_TMPDIR to a folder with enough free space";

/// Error text setuid Apptainer prints when it refuses a kernel SquashFS mount.
pub(super) const SETUID_MOUNT_ERROR: &str = "in setuid mode, try --userns";

/// What to do when a setuid Apptainer installation refuses to mount a SIF.
pub const SETUID_MOUNT_FIX: &str = "set APPTAINER_USERNS=1 so Apptainer mounts the image in a \
     user namespace with squashfuse instead of setuid mode, or install squashfuse system-wide for \
     Apptainer";

/// Picks the most specific remedy for an Apptainer [`Start::Fails`] message.
pub fn start_fix(error: &str) -> &'static str {
    if error.contains(SETUID_MOUNT_ERROR) {
        SETUID_MOUNT_FIX
    } else if error
        .to_ascii_lowercase()
        .contains("no space left on device")
    {
        UNPACK_FIX
    } else {
        START_FIX
    }
}

/// The folder Apptainer uses for temporary sandboxes (`APPTAINER_TMPDIR` ->
/// `SINGULARITY_TMPDIR` -> `TMPDIR` -> `/tmp`).
pub fn apptainer_tmpdir() -> PathBuf {
    tmpdir_from(|name| std::env::var_os(name))
}

fn tmpdir_from(get: impl Fn(&str) -> Option<OsString>) -> PathBuf {
    for var in ["APPTAINER_TMPDIR", "SINGULARITY_TMPDIR", "TMPDIR"] {
        if let Some(value) = get(var).filter(|v| !v.to_string_lossy().trim().is_empty()) {
            return PathBuf::from(value);
        }
    }
    #[cfg(unix)]
    return PathBuf::from("/tmp");
    #[cfg(not(unix))]
    std::env::temp_dir()
}

fn free_space(dir: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        let s = rustix::fs::statvfs(dir).ok()?;
        Some(s.f_bavail.saturating_mul(if s.f_frsize > 0 {
            s.f_frsize
        } else {
            s.f_bsize
        }))
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}

#[derive(Clone, Copy)]
struct UnpackSpace {
    image: Option<u64>,
    measured: Option<NonZeroU64>,
    free: Option<u64>,
}

impl UnpackSpace {
    fn required(self) -> Option<u64> {
        self.measured.map(NonZeroU64::get).or_else(|| {
            self.image
                .filter(|&b| b > 0)
                .map(|b| b.saturating_mul(UNPACK_SPACE_FACTOR))
        })
    }
}

fn unpack_message(
    tmpdir: &Path,
    estimate: UnpackSpace,
    timed_out: Option<Duration>,
    remedy: bool,
) -> String {
    let dir = tmpdir.display();
    let space = match (estimate.required(), estimate.free) {
        (Some(bytes), free) => {
            let basis = if estimate.measured.is_some() {
                format!("set by {UNPACK_BYTES_ENV}")
            } else {
                format!("about {UNPACK_SPACE_FACTOR}x the image size")
            };
            let size = examples::size(bytes);
            let available = free.map_or_else(String::new, |f| {
                format!(", while {dir} has {} free", examples::size(f))
            });
            format!("needs roughly {size} ({basis}){available}")
        }
        (None, Some(f)) => format!("{dir} has {} free", examples::size(f)),
        (None, None) => format!("uses {dir}"),
    };
    let head = format!("this Apptainer unpacks the whole image into {dir} on every start");
    match (remedy, timed_out) {
        (false, _) => format!("{head}, which {space}"),
        (true, Some(limit)) => format!(
            "{head} ({space}) and did not finish within {}s, so jobs are tried without confirmation; {UNPACK_FIX}",
            limit.as_secs()
        ),
        (true, None) => format!("{head} (slow; {space}); {UNPACK_FIX}"),
    }
}

/// Removes `path` recursively, fixing read-only extracted directories first
/// without following symlinks.
fn remove_tree(path: &Path) -> io::Result<()> {
    let remove = |p: &Path| match std::fs::remove_dir_all(p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    };
    if remove(path).is_ok() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut stack = vec![path.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(meta) = std::fs::symlink_metadata(&dir) else {
                continue;
            };
            if !meta.file_type().is_dir() {
                continue;
            }
            let mode = meta.permissions().mode();
            if mode & 0o700 != 0o700 {
                let _ =
                    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode | 0o700));
            }
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                if std::fs::symlink_metadata(entry.path()).is_ok_and(|m| m.file_type().is_dir()) {
                    stack.push(entry.path());
                }
            }
        }
    }
    remove(path)
}

#[derive(Default)]
struct Observe {
    last: VecDeque<String>,
    unpacked: Option<UnpackSpace>,
    no_space: Option<String>,
    extraction_fatal: bool,
    extract_failed: bool,
    extraction_full: Option<String>,
}

// A path can itself contain ": ". Match the entire argument (or the absolute
// path Apptainer may print for a relative argument) before reading the suffix.
fn after_path<'a>(reported: &'a str, expected: &Path, suffix: &str) -> Option<&'a str> {
    let strip = |path: &Path| {
        reported
            .strip_prefix(path.to_string_lossy().trim_end_matches('/'))?
            .strip_prefix(suffix)
    };
    let rest = strip(expected);
    if rest.is_some() || expected.is_absolute() {
        return rest;
    }
    strip(&std::path::absolute(expected).ok()?)
}

impl Observe {
    // Apptainer may emit the fatal header and unsquashfs cause on separate
    // lines. Keep the cause even if later progress output fills the log tail.
    fn extraction_error(&mut self, line: &str, image: &Path, scratch: &Path) {
        let mut staging = false;
        if is_apptainer_line(line, "FATAL", "") {
            // Tool stderr shares this stream. "while extracting features" is
            // not evidence that Apptainer was unpacking the selected image.
            self.extraction_fatal = line
                .split_once("while extracting ")
                .and_then(|(_, rest)| after_path(rest, image, ":"))
                .is_some();
            staging = line
                .split_once("write ")
                .and_then(|(_, rest)| after_path(rest, scratch, "/archive-"))
                .and_then(|rest| rest.split_once(':'))
                .is_some_and(|(id, _)| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()));
        }
        self.extract_failed |= self.extraction_fatal
            && (line.contains("root filesystem extraction failed")
                || line.contains("extract command failed"));
        if (self.extraction_fatal || staging)
            && self.extraction_full.is_none()
            && line
                .to_ascii_lowercase()
                .contains("no space left on device")
        {
            let cause = detect::said(line);
            self.extraction_full = Some(
                if cause
                    .to_ascii_lowercase()
                    .contains("no space left on device")
                {
                    cause
                } else {
                    "Apptainer extraction failed: No space left on device".to_string()
                },
            );
        }
    }
}

struct ApptainerRun {
    outcome: RunOutcome,
    tmpdir: PathBuf,
    obs: Observe,
}

impl ApptainerRun {
    fn output(&self) -> String {
        self.obs
            .last
            .iter()
            .rev()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// Runs `apptainer` with a private `0700` `APPTAINER_TMPDIR` subfolder, stops
/// immediately when unpacking starts with too little free space, and removes
/// the temporary folder on a blocking thread.
async fn run_apptainer(
    image: &Path,
    measured: Option<NonZeroU64>,
    args: &[String],
    on_line: impl Fn(String) -> bool + Clone + Send + 'static,
    status: Arc<dyn StatusReporter>,
    cancel: CancellationToken,
) -> io::Result<ApptainerRun> {
    const LAST: usize = 100;
    let tmpdir = apptainer_tmpdir();
    let candidate = tmpdir.join(format!(
        "neurodesk-compute-apptainer-{}",
        crate::api::new_job_id()
    ));
    #[cfg(unix)]
    let run_tmp = {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&candidate)
            .ok()
            .map(|()| candidate)
    };
    #[cfg(not(unix))]
    let run_tmp = std::fs::create_dir(&candidate).ok().map(|()| candidate);

    let state = Arc::new(Mutex::new(Observe::default()));
    let (state_cb, image_path, tmp_cb) = (state.clone(), image.to_path_buf(), tmpdir.clone());
    let scratch = run_tmp.as_deref().unwrap_or(&tmpdir).to_path_buf();
    let run_cancel = cancel.child_token();
    let cancel_cb = run_cancel.clone();
    let keep = move |line: String| {
        let mut obs = state_cb.lock().unwrap_or_else(PoisonError::into_inner);
        if obs.unpacked.is_none() && starts_unpacking(&line) {
            let estimate = UnpackSpace {
                image: std::fs::metadata(&image_path).ok().map(|m| m.len()),
                measured,
                free: free_space(&tmp_cb),
            };
            obs.unpacked = Some(estimate);
            if matches!((estimate.required(), estimate.free), (Some(need), Some(free)) if free < need)
            {
                obs.no_space = Some(unpack_message(&tmp_cb, estimate, None, false));
                cancel_cb.cancel();
            }
        }
        obs.extraction_error(&line, &image_path, &scratch);
        obs.last.truncate(LAST - 1);
        obs.last.push_front(line.clone());
        drop(obs);
        on_line(line)
    };

    let result = run_with(
        "apptainer",
        args,
        |cmd| configure_child(cmd, run_tmp.as_deref()),
        keep,
        status,
        run_cancel,
        KillStrategy::Apptainer,
    )
    .await;
    if let Some(dir) = run_tmp {
        let label = dir.clone();
        match tokio::task::spawn_blocking(move || remove_tree(&dir)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                tracing::warn!(path = %label.display(), %error, "could not remove temporary Apptainer directory")
            }
            Err(error) => {
                tracing::warn!(path = %label.display(), %error, "temporary Apptainer cleanup task failed")
            }
        }
    }
    let outcome = result?;
    let mut obs = std::mem::take(&mut *state.lock().unwrap_or_else(PoisonError::into_inner));
    if matches!(outcome, RunOutcome::Exited(code) if code != 0) && obs.no_space.is_none() {
        obs.no_space = obs.extraction_full.take();
    }
    Ok(ApptainerRun {
        outcome,
        tmpdir,
        obs,
    })
}

/// Runs `true` in the image as a job would run its tool, with an empty folder in
/// place of the job's: the image must not see the files of the server.
pub async fn start(config: &ServeConfig, limit: Duration, cancel: CancellationToken) -> Start {
    let folder = config
        .data_dir
        .join(format!("apptainer-check-{}", crate::api::new_job_id()));
    if let Err(error) = std::fs::create_dir(&folder) {
        return Start::Fails(format!("cannot create {}: {error}", folder.display()));
    }
    let image = Path::new(&config.image);
    let args = exec_args(image, !config.cpu, &folder, &["true".to_string()], None);
    let timeout_cancel = cancel.child_token();
    let mut timed_out = false;
    let run = run_apptainer(
        image,
        config.apptainer_unpack_bytes,
        &args,
        |_| true,
        Arc::new(Unreported),
        timeout_cancel.clone(),
    );
    tokio::pin!(run);
    let run = tokio::select! {
        outcome = &mut run => outcome,
        _ = tokio::time::sleep(limit) => {
            timed_out = true;
            timeout_cancel.cancel();
            run.await
        }
    };
    let _ = std::fs::remove_dir_all(&folder);
    let run = match run {
        Ok(run) => run,
        Err(error) => return Start::Fails(error.to_string()),
    };
    if let Some(problem) = run.obs.no_space {
        return Start::NoSpace(problem);
    }
    match run.outcome {
        RunOutcome::Exited(0) => match run.obs.unpacked {
            Some(estimate) => Start::Unpacks {
                warning: unpack_message(&run.tmpdir, estimate, None, true),
                confirmed: true,
            },
            None => Start::Works,
        },
        RunOutcome::Cancelled if timed_out => match run.obs.unpacked {
            Some(estimate) => Start::Unpacks {
                warning: unpack_message(&run.tmpdir, estimate, Some(limit), true),
                confirmed: false,
            },
            None => Start::Unknown(limit),
        },
        RunOutcome::Cancelled => Start::Unknown(limit),
        _ => Start::Fails(detect::said(&run.output())),
    }
}

/// The check belongs to no job whose state could change.
struct Unreported;

impl StatusReporter for Unreported {
    fn report(&self, _event: RunnerEvent) -> io::Result<()> {
        Ok(())
    }
}

impl Runner for ApptainerRunner {
    fn kind(&self) -> RunnerKind {
        RunnerKind::Apptainer
    }

    fn paths(&self, _job_dir: &Path) -> ToolPaths {
        ToolPaths::container()
    }

    fn run(&self, request: RunRequest, context: RunContext) -> RunFuture {
        let (image, data_dir) = (self.image.clone(), self.data_dir.clone());
        let measured = self.unpack_bytes;
        Box::pin(async move {
            let cache = cuda_cache::prepare(
                data_dir,
                RunnerKind::Apptainer,
                image.to_string_lossy().into_owned(),
                &request,
            )
            .await;
            let args = apptainer_args(&image, &request, cache.as_ref().map(|c| c.path.as_path()));
            let lines = context.lines.clone();
            let result = run_apptainer(
                &image,
                measured,
                &args,
                move |line| lines.send(line).is_ok(),
                context.status,
                context.cancel,
            )
            .await
            .map(|run| {
                if let Some(problem) = &run.obs.no_space {
                    let message = format!("{problem}; {UNPACK_FIX}");
                    let _ = context.lines.send(message.clone());
                    return RunOutcome::Failed {
                        code: "runner-unavailable",
                        message,
                    };
                }
                if let RunOutcome::Exited(code) = run.outcome {
                    if code != 0 {
                        let setuid = run
                            .obs
                            .last
                            .iter()
                            .any(|l| is_apptainer_line(l, "FATAL", SETUID_MOUNT_ERROR));
                        if setuid || run.obs.extract_failed {
                            let said = detect::said(&run.output());
                            let message = if setuid {
                                format!(
                                    "{} exited with status {code}: {said}; {SETUID_MOUNT_FIX}",
                                    request.job.tool
                                )
                            } else {
                                format!("{} exited with status {code}: {said}", request.job.tool)
                            };
                            return RunOutcome::Failed {
                                code: "tool-failed",
                                message,
                            };
                        }
                    }
                }
                run.outcome
            });
            if let Some(cache) = cache {
                cache.finish(&result).await;
            }
            result
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extraction_requires_the_selected_image_or_our_staging_file() {
        let image = Path::new("/images/my scan.simg");
        let scratch = Path::new("/scratch/run one");
        for (detail, expected) in [
            ("while extracting /images/my scan.simg", true),
            ("while extracting /images/my scan.simg.bak", false),
            ("write /scratch/run one/archive-123", true),
            ("write /scratch/run one/archive-123.nii", false),
            ("write /scratch/run one/archive-results", false),
            ("write /scratch/archive-123", false),
            ("write /job/out/archive-123", false),
            ("extract command failed", false),
            ("root filesystem extraction failed", false),
        ] {
            let mut obs = Observe::default();
            let line = format!("FATAL: {detail}: no space left on device");
            obs.extraction_error(&line, image, scratch);
            assert_eq!(obs.extraction_full.is_some(), expected, "{detail}");
            assert!(!obs.extract_failed, "{detail}");
        }
    }

    #[test]
    fn extraction_matches_colons_inside_image_and_scratch_paths() {
        let image = Path::new("/images/scan: final.simg");
        let scratch = Path::new("/scratch/run: one");
        for (detail, expected) in [
            ("while extracting /images/scan: final.simg", true),
            ("while extracting /images/scan: final.simg.bak", false),
            ("write /scratch/run: one/archive-123", true),
            ("write /scratch/run: one/archive-123.nii", false),
        ] {
            let mut obs = Observe::default();
            let line = format!("FATAL: {detail}: no space left on device");
            obs.extraction_error(&line, image, scratch);
            assert_eq!(obs.extraction_full.is_some(), expected, "{detail}");
        }
    }

    #[test]
    fn extraction_matches_relative_image_and_separate_cause() {
        let image = Path::new("images/my scan.simg");
        let scratch = Path::new("/scratch");
        for reported in [image.to_path_buf(), std::path::absolute(image).unwrap()] {
            let mut obs = Observe::default();
            let header = format!("FATAL: while extracting {}:", reported.display());
            obs.extraction_error(&header, image, scratch);
            let cause = "extract command failed: no space left on device";
            obs.extraction_error(cause, image, scratch);
            assert!(obs.extract_failed);
            assert!(obs.extraction_full.is_some());
        }
    }

    #[test]
    fn builds_gpu_cpu_and_cache_arguments() {
        let request = RunRequest {
            job_id: "abc".into(),
            job_dir: PathBuf::from("/data/jobs/abc"),
            argv: vec!["nesvor".into(), "reconstruct".into()],
            job: crate::tools::ValidatedJob {
                tool: "nesvor".into(),
                command: "reconstruct".into(),
                inputs: crate::tools::JobInputs::Nesvor { stacks: Vec::new() },
                options: serde_json::Map::new(),
                warnings: Vec::new(),
            },
            gpu: true,
            image: None,
            min_cuda: None,
            project: None,
            resume: None,
        };
        let image = Path::new("/images/nesvor.simg");
        let plain = apptainer_args(image, &request, None).join(" ");
        assert_eq!(
            plain,
            "exec --containall --nv -B /data/jobs/abc:/job /images/nesvor.simg nesvor reconstruct"
        );

        let cached =
            apptainer_args(image, &request, Some(Path::new("/data/cuda-cache/k"))).join(" ");
        assert_eq!(
            cached,
            "exec --containall --nv -B /data/jobs/abc:/job --env CUDA_CACHE_PATH=/cuda-cache --env CUDA_CACHE_MAXSIZE=536870912 -B /data/cuda-cache/k:/cuda-cache /images/nesvor.simg nesvor reconstruct"
        );

        let cpu = RunRequest {
            gpu: false,
            ..request
        };
        let cpu_args = apptainer_args(image, &cpu, Some(Path::new("/data/cuda-cache/k"))).join(" ");
        assert!(!cpu_args.contains("--nv"));
        assert!(!cpu_args.contains("CUDA_CACHE_"));
        assert!(!cpu_args.contains(":/cuda-cache"));
    }

    #[test]
    fn tmpdir_precedence_and_start_fix() {
        let env = |pairs: &[(&str, &str)]| {
            let map: std::collections::HashMap<&str, &str> = pairs.iter().copied().collect();
            tmpdir_from(move |k| map.get(k).map(OsString::from))
        };
        assert_eq!(
            env(&[("APPTAINER_TMPDIR", "/a"), ("SINGULARITY_TMPDIR", "/s")]),
            PathBuf::from("/a")
        );
        assert_eq!(
            env(&[("APPTAINER_TMPDIR", " "), ("SINGULARITY_TMPDIR", "/s")]),
            PathBuf::from("/s")
        );
        assert_eq!(env(&[("TMPDIR", "/t")]), PathBuf::from("/t"));
        #[cfg(unix)]
        assert_eq!(env(&[]), PathBuf::from("/tmp"));

        assert_eq!(start_fix("configuration disallows users from mounting SIF squashFS partition in setuid mode, try --userns"), SETUID_MOUNT_FIX);
        assert_eq!(
            start_fix("root filesystem extraction failed: No space left on device"),
            UNPACK_FIX
        );
        assert_eq!(
            start_fix(
                "container creation failed: mount proc->/proc error: operation not permitted"
            ),
            START_FIX
        );
    }

    #[cfg(unix)]
    #[test]
    fn remove_tree_removes_read_only_extracted_directories() {
        use std::os::unix::fs::PermissionsExt;
        if rustix::process::geteuid().is_root() {
            eprintln!("skipping read-only remove_tree check as root");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("rootfs-test");
        let nested = tree.join("root/etc");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("file"), b"data").unwrap();
        for p in [&nested, &tree.join("root")] {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o555)).unwrap();
        }
        assert!(std::fs::remove_dir_all(&tree).is_err());
        remove_tree(&tree).unwrap();
        assert!(!tree.exists());
    }
}
