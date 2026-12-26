//! `apptainer exec` runner.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use super::cuda_cache;
use super::process::{run_process_with_env, run_with_env, KillStrategy};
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

/// Peak space in `APPTAINER_TMPDIR` relative to the `.simg` file size when
/// Apptainer unpacks a SIF: roughly 1x for the staging copy (`archive-*`) plus
/// 2-3x for the uncompressed root filesystem (`root/`).
const UNPACK_SPACE_FACTOR: u64 = 4;

/// Line Apptainer logs (at default `INFO` level) right before `convertImage`
/// copies and unpacks a SIF image into a temporary sandbox.
const UNPACKING_MARKER: &str = "Converting SIF file to temporary sandbox";

/// Whether Apptainer starts containers with the flags of a job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Start {
    /// It does.
    Works,
    /// It unpacks the whole image to a temporary folder on every start (slow,
    /// valid when that folder has enough free space). `confirmed` is `true`
    /// when `true` finished within the limit and `false` when it timed out.
    Unpacks {
        /// Plain-word warning with folder, space estimate and remedy.
        warning: String,
        /// Whether the check command completed within the timeout.
        confirmed: bool,
    },
    /// It reported this error, so every job fails.
    Fails(String),
    /// The check did not finish within this time; jobs are tried.
    Unknown(Duration),
}

/// What to do when [`Start::Fails`] for a general container creation error.
pub const START_FIX: &str = "run the server where Apptainer may create isolated containers, which \
     is often not allowed inside another container, or use --runner docker";

/// What to do when Apptainer unpacks the image without enough temporary space
/// (or fails with no space left on device).
pub const UNPACK_FIX: &str = "install squashfuse (with a setuid Apptainer installation also set \
     APPTAINER_USERNS=1), or point APPTAINER_TMPDIR to a folder with enough free space";

/// What to do when a setuid Apptainer installation refuses to mount a SIF
/// squashfs partition (for example when `squashfuse_ll` is only on the user's
/// `PATH`).
pub const SETUID_MOUNT_FIX: &str = "set APPTAINER_USERNS=1 so Apptainer mounts the image in a \
     user namespace with squashfuse instead of setuid mode, or install squashfuse system-wide for \
     Apptainer";

/// Picks the most specific remedy for an Apptainer [`Start::Fails`] message.
pub fn start_fix(error: &str) -> &'static str {
    if error.contains("in setuid mode, try --userns") {
        SETUID_MOUNT_FIX
    } else if error.contains("unpacks the whole image")
        || error
            .to_ascii_lowercase()
            .contains("no space left on device")
    {
        UNPACK_FIX
    } else {
        START_FIX
    }
}

/// The folder Apptainer uses for temporary sandboxes (`convertImage`),
/// matching Apptainer's `APPTAINER_TMPDIR` -> `SINGULARITY_TMPDIR` ->
/// `TMPDIR` -> `/tmp` precedence.
pub fn apptainer_tmpdir() -> PathBuf {
    tmpdir_from(|name| std::env::var_os(name))
}

fn tmpdir_from(get: impl Fn(&str) -> Option<OsString>) -> PathBuf {
    for var in ["APPTAINER_TMPDIR", "SINGULARITY_TMPDIR", "TMPDIR"] {
        if let Some(value) = get(var) {
            if !value.to_string_lossy().trim().is_empty() {
                return PathBuf::from(value);
            }
        }
    }
    #[cfg(unix)]
    {
        PathBuf::from("/tmp")
    }
    #[cfg(not(unix))]
    {
        std::env::temp_dir()
    }
}

/// Available bytes for non-root users on the filesystem holding `dir`, via
/// POSIX `df -Pk`.
async fn free_space(dir: &Path) -> Option<u64> {
    let output = Command::new("df")
        .arg("-Pk")
        .arg("--")
        .arg(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_df_available(&String::from_utf8_lossy(&output.stdout))
}

/// Parses the `Available` (1024-byte blocks) column from POSIX `df -Pk` output.
fn parse_df_available(output: &str) -> Option<u64> {
    let line = output
        .lines()
        .skip(1)
        .find(|line| !line.trim().is_empty())?;
    let fields: Vec<&str> = line.split_whitespace().collect();
    // Columns: Filesystem 1024-blocks Used Available Capacity% Mounted on
    // Finding the `%` column tolerates spaces in both Filesystem and mountpoint.
    for i in 3..fields.len() {
        if fields[i].ends_with('%')
            && fields[i - 3].parse::<u64>().is_ok()
            && fields[i - 2].parse::<u64>().is_ok()
        {
            let kib = fields[i - 1].parse::<u64>().ok()?;
            return Some(kib.saturating_mul(1024));
        }
    }
    None
}

fn space_detail(tmpdir: &Path, image_bytes: Option<u64>, free_bytes: Option<u64>) -> String {
    match (image_bytes.filter(|&b| b > 0), free_bytes) {
        (Some(image), Some(free)) => {
            let need = image.saturating_mul(UNPACK_SPACE_FACTOR);
            format!(
                "needs roughly {} (about {UNPACK_SPACE_FACTOR}x the {} image), while {} has {} free",
                examples::size(need),
                examples::size(image),
                tmpdir.display(),
                examples::size(free)
            )
        }
        (Some(image), None) => {
            let need = image.saturating_mul(UNPACK_SPACE_FACTOR);
            format!(
                "needs roughly {} (about {UNPACK_SPACE_FACTOR}x the {} image) in {}",
                examples::size(need),
                examples::size(image),
                tmpdir.display()
            )
        }
        (None, Some(free)) => format!("{} has {} free", tmpdir.display(), examples::size(free)),
        (None, None) => format!("uses {}", tmpdir.display()),
    }
}

fn unpack_no_space(tmpdir: &Path, image_bytes: Option<u64>, free_bytes: Option<u64>) -> String {
    format!(
        "this Apptainer unpacks the whole image into {} on every start, which {}",
        tmpdir.display(),
        space_detail(tmpdir, image_bytes, free_bytes)
    )
}

fn unpack_warning(
    tmpdir: &Path,
    image_bytes: Option<u64>,
    free_bytes: Option<u64>,
    timed_out: Option<Duration>,
) -> String {
    let detail = space_detail(tmpdir, image_bytes, free_bytes);
    match timed_out {
        Some(limit) => format!(
            "this Apptainer unpacks the whole image into {} on every start ({detail}) and did not \
             finish within {}s, so jobs are tried without confirmation; {UNPACK_FIX}",
            tmpdir.display(),
            limit.as_secs()
        ),
        None => format!(
            "this Apptainer unpacks the whole image into {} on every start (slow; {detail}); \
             {UNPACK_FIX}",
            tmpdir.display()
        ),
    }
}

/// Removes `path` recursively, making read-only extracted directories writable
/// first if the initial removal fails (mirrors Apptainer's `types.FixPerms`).
fn remove_tree(path: &Path) {
    if std::fs::remove_dir_all(path).is_ok() {
        return;
    }
    #[cfg(unix)]
    make_dirs_writable(path);
    let _ = std::fs::remove_dir_all(path);
}

#[cfg(unix)]
fn make_dirs_writable(root: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(meta) = std::fs::symlink_metadata(&dir) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let mode = meta.permissions().mode();
        if mode & 0o700 != 0o700 {
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode | 0o700));
        }
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if std::fs::symlink_metadata(&path)
                    .is_ok_and(|entry_meta| entry_meta.file_type().is_dir())
                {
                    stack.push(path);
                }
            }
        }
    }
}

/// Per-invocation `APPTAINER_TMPDIR` subfolder inside `base` so any `rootfs-*`
/// or `tmp-rootfs-*` left behind when Apptainer is killed mid-`unsquashfs` is
/// always cleaned up on drop.
struct RunTmpDir {
    path: PathBuf,
}

impl RunTmpDir {
    fn create_in(base: &Path) -> Option<Self> {
        let path = base.join(format!(
            "neurodesk-compute-apptainer-{}",
            crate::api::new_job_id()
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&path).ok()?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir(&path).ok()?;
        Some(Self { path })
    }
}

impl Drop for RunTmpDir {
    fn drop(&mut self) {
        remove_tree(&self.path);
    }
}

/// Removes an `apptainer-check-*` directory on drop.
struct CheckDir(PathBuf);

impl Drop for CheckDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Removes old empty `apptainer-check-*` folders left behind in `data_dir`
/// when a server was killed during its start-up check. Only called by a server
/// holding the data directory lock; `min_age` protects a concurrent `doctor`.
pub fn cleanup_stale_checks(data_dir: &Path, min_age: Duration) {
    let Ok(entries) = std::fs::read_dir(data_dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with("apptainer-check-")
        {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let old = meta
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= min_age);
        if old {
            // `remove_dir` deletes only empty directories.
            let _ = std::fs::remove_dir(&path);
        }
    }
}

/// Runs `true` in the image as a job would run its tool, with an empty folder in
/// place of the job's: the image must not see the files of the server.
pub async fn start(config: &ServeConfig, limit: Duration) -> Start {
    let folder = format!("apptainer-check-{}", crate::api::new_job_id());
    let folder = config.data_dir.join(folder);
    if let Err(error) = std::fs::create_dir(&folder) {
        return Start::Fails(format!("cannot create {}: {error}", folder.display()));
    }
    let guard = CheckDir(folder);
    start_with(config, &guard.0, limit).await
}

async fn start_with(config: &ServeConfig, folder: &Path, limit: Duration) -> Start {
    /// Lines of the output that are kept for the message.
    const LAST: usize = 100;
    let image = Path::new(&config.image);
    let image_bytes = std::fs::metadata(image).ok().map(|meta| meta.len());
    let base_tmpdir = apptainer_tmpdir();
    let free_bytes = free_space(&base_tmpdir).await;
    let enough_space = match (image_bytes, free_bytes) {
        (Some(bytes), Some(free)) => free >= bytes.saturating_mul(UNPACK_SPACE_FACTOR),
        _ => true,
    };
    let run_tmp = RunTmpDir::create_in(&base_tmpdir);
    let argv = ["true".to_string()];
    let args = exec_args(image, !config.cpu, folder, &argv, None);
    let last = Arc::new(Mutex::new(VecDeque::new()));
    let kept = last.clone();
    let saw_unpacking = Arc::new(AtomicBool::new(false));
    let saw = saw_unpacking.clone();
    let stopped_for_space = Arc::new(AtomicBool::new(false));
    let stopped = stopped_for_space.clone();
    let (status, cancel) = (Arc::new(Unreported), CancellationToken::new());
    let cancel_on_unpack = cancel.clone();
    let keep = move |line: String| {
        if line.contains(UNPACKING_MARKER) {
            saw.store(true, Ordering::Relaxed);
            if !enough_space {
                stopped.store(true, Ordering::Relaxed);
                cancel_on_unpack.cancel();
            }
        }
        let mut last = kept.lock().unwrap_or_else(PoisonError::into_inner);
        last.truncate(LAST - 1);
        last.push_front(line);
        true
    };
    let kill = KillStrategy::Apptainer;
    let outcome = {
        let extra_env: Vec<(&str, &std::ffi::OsStr)> = run_tmp
            .as_ref()
            .map(|tmp| vec![("APPTAINER_TMPDIR", tmp.path.as_os_str())])
            .unwrap_or_default();
        let run = run_with_env(
            "apptainer",
            &args,
            &extra_env,
            keep,
            status,
            cancel.clone(),
            kill,
        );
        tokio::pin!(run);
        tokio::select! {
            outcome = &mut run => outcome,
            _ = tokio::time::sleep(limit) => {
                cancel.cancel();
                run.await
            }
        }
    };
    drop(run_tmp);
    let unpacked = saw_unpacking.load(Ordering::Relaxed);
    let no_space = stopped_for_space.load(Ordering::Relaxed);
    match outcome {
        Ok(RunOutcome::Exited(0)) if unpacked => Start::Unpacks {
            warning: unpack_warning(&base_tmpdir, image_bytes, free_bytes, None),
            confirmed: true,
        },
        Ok(RunOutcome::Exited(0)) => Start::Works,
        Ok(_) if no_space => Start::Fails(unpack_no_space(&base_tmpdir, image_bytes, free_bytes)),
        Ok(RunOutcome::Cancelled) if unpacked => Start::Unpacks {
            warning: unpack_warning(&base_tmpdir, image_bytes, free_bytes, Some(limit)),
            confirmed: false,
        },
        Ok(RunOutcome::Cancelled) => Start::Unknown(limit),
        Ok(_) => {
            let last = last.lock().unwrap_or_else(PoisonError::into_inner);
            let output: Vec<String> = last.iter().rev().cloned().collect();
            Start::Fails(detect::said(&output.join("\n")))
        }
        Err(error) => Start::Fails(error.to_string()),
    }
}

/// The check belongs to no job whose state could change.
struct Unreported;

impl StatusReporter for Unreported {
    fn report(&self, _event: RunnerEvent) -> std::io::Result<()> {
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
        let image = self.image.clone();
        let data_dir = self.data_dir.clone();
        Box::pin(async move {
            let image_ref = image.to_string_lossy().into_owned();
            let cache =
                cuda_cache::prepare(data_dir, RunnerKind::Apptainer, image_ref, &request).await;
            let args = apptainer_args(&image, &request, cache.as_ref().map(|c| c.path.as_path()));
            let run_tmp = RunTmpDir::create_in(&apptainer_tmpdir());
            let extra_env: Vec<(&str, &std::ffi::OsStr)> = run_tmp
                .as_ref()
                .map(|tmp| vec![("APPTAINER_TMPDIR", tmp.path.as_os_str())])
                .unwrap_or_default();
            let result = run_process_with_env(
                "apptainer",
                &args,
                &extra_env,
                context,
                KillStrategy::Apptainer,
            )
            .await;
            drop(run_tmp);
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
    fn tmpdir_precedence_matches_apptainer() {
        let env = |pairs: &[(&str, &str)]| {
            let map: std::collections::HashMap<&str, &str> = pairs.iter().copied().collect();
            tmpdir_from(move |k| map.get(k).map(OsString::from))
        };
        assert_eq!(
            env(&[
                ("APPTAINER_TMPDIR", "/a"),
                ("SINGULARITY_TMPDIR", "/s"),
                ("TMPDIR", "/t")
            ]),
            PathBuf::from("/a")
        );
        assert_eq!(
            env(&[
                ("APPTAINER_TMPDIR", "  "),
                ("SINGULARITY_TMPDIR", "/s"),
                ("TMPDIR", "/t")
            ]),
            PathBuf::from("/s")
        );
        assert_eq!(env(&[("TMPDIR", "/t")]), PathBuf::from("/t"));
        #[cfg(unix)]
        assert_eq!(env(&[]), PathBuf::from("/tmp"));
    }

    #[test]
    fn parses_posix_df_available_bytes() {
        let standard = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n\
                        /dev/sdd        1055762868 306282712 695776684      31% /\n";
        assert_eq!(parse_df_available(standard), Some(695_776_684 * 1024));

        let spaced = "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
                      my remote fs 10000 3000 7000 30% /mnt/my scratch\n";
        assert_eq!(parse_df_available(spaced), Some(7000 * 1024));

        assert_eq!(parse_df_available("Filesystem\n"), None);
    }

    #[test]
    fn start_fix_picks_specific_remedies() {
        assert_eq!(
            start_fix("container creation failed: configuration disallows users from mounting SIF squashFS partition in setuid mode, try --userns"),
            SETUID_MOUNT_FIX
        );
        assert_eq!(
            start_fix("this Apptainer unpacks the whole image into /tmp on every start, which needs roughly 21.6 GB, while /tmp has 13.0 GB free"),
            UNPACK_FIX
        );
        assert_eq!(
            start_fix("root filesystem extraction failed: Write on output file failed because No space left on device"),
            UNPACK_FIX
        );
        assert_eq!(
            start_fix(
                "container creation failed: mount proc->/proc error: operation not permitted"
            ),
            START_FIX
        );
    }

    #[test]
    fn cleanup_stale_checks_removes_only_old_empty_check_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("apptainer-check-old");
        let nonempty = dir.path().join("apptainer-check-nonempty");
        let unrelated = dir.path().join("other-empty");
        std::fs::create_dir(&empty).unwrap();
        std::fs::create_dir(&nonempty).unwrap();
        std::fs::write(nonempty.join("keep"), b"x").unwrap();
        std::fs::create_dir(&unrelated).unwrap();

        // With a large min_age (as for a live concurrent doctor), nothing is removed.
        cleanup_stale_checks(dir.path(), Duration::from_secs(300));
        assert!(empty.is_dir());
        assert!(nonempty.is_dir());
        assert!(unrelated.is_dir());

        // Once old enough, only the empty apptainer-check-* directory is removed.
        cleanup_stale_checks(dir.path(), Duration::ZERO);
        assert!(!empty.exists());
        assert!(nonempty.join("keep").is_file());
        assert!(unrelated.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn remove_tree_removes_read_only_extracted_directories() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("rootfs-test");
        let nested = tree.join("root/etc");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("file"), b"data").unwrap();
        std::fs::set_permissions(&nested, std::fs::Permissions::from_mode(0o555)).unwrap();
        std::fs::set_permissions(tree.join("root"), std::fs::Permissions::from_mode(0o555))
            .unwrap();
        remove_tree(&tree);
        assert!(!tree.exists());
    }
}
