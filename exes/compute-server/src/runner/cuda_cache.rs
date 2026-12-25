//! Host-side NVIDIA CUDA JIT compilation cache for GPU container jobs.
//!
//! When a container is removed after each run (`docker run --rm`, or Apptainer
//! with `--containall`), the NVIDIA driver's on-disk compute cache (default
//! `$HOME/.nv/ComputeCache`) is discarded, forcing every NeSVoR job to
//! JIT-compile PTX kernels again. Mounting a host directory under
//! `<data-dir>/cuda-cache/<image-key>` and pointing `CUDA_CACHE_PATH` at it
//! persists the compiled binaries across jobs without depending on `$HOME`.
//!
//! Safety invariants:
//! - Only NeSVoR GPU jobs use the cache (`request.gpu && tool == "nesvor"`).
//!   SCT does not use a GPU, and histo2mri ships modern CUDA 13 PyTorch wheels
//!   with no measured JIT startup penalty.
//! - Each `(runner, image)` gets its own directory keyed by SHA-256, so
//!   different images never share or evict each other's entries.
//! - Sibling `.lock` and `.dirty` control files live outside the mounted
//!   directory so the container never sees them, and the server never reads or
//!   executes any file written by a container inside the cache directory.
//! - A non-blocking `flock` prevents two containers from writing the same cache
//!   concurrently; if locked, the second job runs without the cache.
//! - If a job is cancelled, crashes, exits non-zero, or the server stops
//!   mid-run, `.dirty` stays on disk and the next run wipes and recreates the
//!   directory before mounting it.
//! - Any error preparing or verifying the directory falls back to running the
//!   job without the cache.

use std::fs::{DirBuilder, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use ring::digest::{Context, SHA256};

use super::{RunOutcome, RunRequest};
use crate::config::RunnerKind;

/// Top-level folder inside `<data-dir>` holding per-image CUDA JIT caches.
pub const DIR_NAME: &str = "cuda-cache";

/// Mount point inside the container, also passed as `CUDA_CACHE_PATH`.
pub const CONTAINER_PATH: &str = "/cuda-cache";

/// Per-image size limit passed as `CUDA_CACHE_MAXSIZE` (512 MiB).
///
/// NVIDIA's documented defaults are 1 GiB (`1073741824`) on desktop/server
/// platforms and 256 MiB (`268435456`) on embedded platforms, with a maximum
/// of 4 GiB (`4294967296`); older drivers defaulted to 32 MiB, which is
/// smaller than NeSVoR's ~78 MB cache on an A100.
pub const MAX_SIZE_BYTES: u64 = 512 * 1024 * 1024;

/// Active cache lease held for the duration of one container run.
pub struct Lease {
    path: PathBuf,
    dirty: PathBuf,
    _lock: File,
}

impl Drop for Lease {
    fn drop(&mut self) {
        // Explicit LOCK_UN releases the flock immediately even if another
        // thread forked a child process that briefly shares the open file
        // description before exec.
        let _ = self._lock.unlock();
    }
}

impl Lease {
    /// Host directory to mount at [`CONTAINER_PATH`].
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Settles the dirty marker after the container exits.
    ///
    /// A clean exit (`Exited(0)`) or a refusal before the tool started
    /// (`GpuRefused`) clears `.dirty` and keeps the cache. Any cancellation,
    /// non-zero exit or runner error leaves `.dirty` in place and removes the
    /// directory so a truncated write cannot affect the next job.
    pub fn finish(self, outcome: &io::Result<RunOutcome>) {
        let clean = matches!(
            outcome,
            Ok(RunOutcome::Exited(0)) | Ok(RunOutcome::GpuRefused(_))
        );
        if clean {
            if let Err(error) = std::fs::remove_file(&self.dirty) {
                if error.kind() != io::ErrorKind::NotFound {
                    tracing::warn!(
                        path = %self.dirty.display(),
                        %error,
                        "could not clear CUDA cache dirty marker"
                    );
                }
            }
        } else if let Err(error) = std::fs::remove_dir_all(&self.path) {
            if error.kind() != io::ErrorKind::NotFound {
                tracing::warn!(
                    path = %self.path.display(),
                    %error,
                    "could not remove CUDA cache after incomplete job"
                );
            }
        }
    }
}

/// Whether a job should mount the CUDA JIT cache.
pub fn eligible(request: &RunRequest) -> bool {
    request.gpu && request.job.tool == "nesvor"
}

/// Stable 32-hex directory name for `(runner, image)`.
///
/// When `image_file` is provided (Apptainer `.simg`) and can be stat'd, its
/// size and modification time are hashed too so replacing the file in place
/// gets a fresh cache directory.
pub fn cache_key(runner: RunnerKind, image: &str, image_file: Option<&Path>) -> String {
    let mut ctx = Context::new(&SHA256);
    ctx.update(runner.id().as_bytes());
    ctx.update(b"\0");
    ctx.update(image.as_bytes());
    if let Some(meta) = image_file.and_then(|path| std::fs::metadata(path).ok()) {
        ctx.update(b"\0");
        ctx.update(&meta.len().to_le_bytes());
        if let Ok(modified) = meta.modified() {
            if let Ok(since_epoch) = modified.duration_since(std::time::UNIX_EPOCH) {
                ctx.update(&since_epoch.as_secs().to_le_bytes());
                ctx.update(&since_epoch.subsec_nanos().to_le_bytes());
            }
        }
    }
    let digest = ctx.finish();
    let mut hex = String::with_capacity(32);
    for byte in &digest.as_ref()[..16] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Prepares and locks the host cache directory for `request`, returning `None`
/// if the job does not need a cache or if the directory cannot be safely
/// created, owned and written.
pub fn prepare(
    data_dir: &Path,
    runner: RunnerKind,
    image: &str,
    image_file: Option<&Path>,
    request: &RunRequest,
) -> Option<Lease> {
    if !eligible(request) {
        return None;
    }
    match try_prepare(data_dir, runner, image, image_file, &request.job_dir) {
        Ok(lease) => Some(lease),
        Err(reason) => {
            tracing::warn!(
                job = %request.job_id,
                %reason,
                "running without CUDA JIT cache"
            );
            None
        }
    }
}

fn try_prepare(
    data_dir: &Path,
    runner: RunnerKind,
    image: &str,
    image_file: Option<&Path>,
    job_dir: &Path,
) -> Result<Lease, String> {
    let root = data_dir.join(DIR_NAME);
    ensure_private_dir(&root)
        .map_err(|error| format!("cannot prepare {}: {error}", root.display()))?;
    verify_dir(&root, job_dir)?;

    let key = cache_key(runner, image, image_file);
    let lock_path = root.join(format!("{key}.lock"));
    reject_symlink(&lock_path)?;
    let lock = open_control_file(&lock_path, true)
        .map_err(|error| format!("cannot open {}: {error}", lock_path.display()))?;
    lock.try_lock()
        .map_err(|error| format!("cache directory is in use by another job: {error}"))?;

    let cache_dir = root.join(&key);
    let dirty = root.join(format!("{key}.dirty"));
    reject_symlink(&dirty)?;
    reject_symlink(&cache_dir)?;

    if std::fs::symlink_metadata(&dirty).is_ok() {
        if let Err(error) = std::fs::remove_dir_all(&cache_dir) {
            if error.kind() != io::ErrorKind::NotFound {
                return Err(format!(
                    "cannot clear dirty cache {}: {error}",
                    cache_dir.display()
                ));
            }
        }
    }

    ensure_private_dir(&cache_dir)
        .map_err(|error| format!("cannot prepare {}: {error}", cache_dir.display()))?;
    verify_dir(&cache_dir, job_dir)?;
    check_bind_path(&cache_dir, runner)?;
    probe_writable(&cache_dir)?;

    open_control_file(&dirty, false)
        .map_err(|error| format!("cannot write {}: {error}", dirty.display()))?;

    Ok(Lease {
        path: cache_dir,
        dirty,
        _lock: lock,
    })
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("refusing symlink at {}", path.display()))
        }
        Ok(_) | Err(_) => Ok(()),
    }
}

fn ensure_private_dir(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(io::Error::other("path is a symlink"));
            }
            if !meta.is_dir() {
                return Err(io::Error::other("path is not a directory"));
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut builder = DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
                Err(error) => Err(error),
            }
        }
        Err(error) => Err(error),
    }
}

fn verify_dir(dir: &Path, job_dir: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(dir)
        .map_err(|error| format!("cannot stat {}: {error}", dir.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!("{} is not a real directory", dir.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let job_meta = std::fs::metadata(job_dir)
            .map_err(|error| format!("cannot stat {}: {error}", job_dir.display()))?;
        if meta.uid() != job_meta.uid() {
            return Err(format!(
                "{} is owned by uid {}, expected {}",
                dir.display(),
                meta.uid(),
                job_meta.uid()
            ));
        }
        if meta.mode() & 0o700 != 0o700 {
            return Err(format!(
                "{} does not grant owner rwx (mode {:o})",
                dir.display(),
                meta.mode() & 0o777
            ));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = job_dir;
        if meta.permissions().readonly() {
            return Err(format!("{} is read-only", dir.display()));
        }
    }
    Ok(())
}

fn check_bind_path(path: &Path, runner: RunnerKind) -> Result<(), String> {
    let Some(text) = path.to_str() else {
        return Err(format!("{} is not valid UTF-8", path.display()));
    };
    #[cfg(unix)]
    {
        if text.contains(':') || (runner == RunnerKind::Apptainer && text.contains(',')) {
            return Err(format!(
                "{} contains a bind-mount delimiter",
                path.display()
            ));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (text, runner);
    }
    Ok(())
}

/// Verifies actual filesystem writability without reading or executing any
/// file inside `dir`. `create_new` uses `O_CREAT | O_EXCL` so it never follows
/// a symlink.
fn probe_writable(dir: &Path) -> Result<(), String> {
    let probe = dir.join(format!(".probe-{}", crate::api::new_job_id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(&probe)
        .map_err(|error| format!("cannot write in {}: {error}", dir.display()))?;
    drop(file);
    std::fs::remove_file(&probe)
        .map_err(|error| format!("cannot remove probe {}: {error}", probe.display()))
}

fn open_control_file(path: &Path, for_lock: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true);
    if for_lock {
        options.read(true).truncate(false);
    } else {
        options.truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{JobInputs, ValidatedJob};

    fn request(tool: &str, gpu: bool, job_dir: PathBuf) -> RunRequest {
        RunRequest {
            job_id: "job-1".into(),
            job_dir,
            argv: vec!["nesvor".into(), "reconstruct".into()],
            job: ValidatedJob {
                tool: tool.into(),
                command: "reconstruct".into(),
                inputs: JobInputs::Nesvor { stacks: Vec::new() },
                options: serde_json::Map::new(),
                warnings: Vec::new(),
            },
            gpu,
            image: None,
            min_cuda: None,
            project: None,
            resume: None,
        }
    }

    #[test]
    fn only_nesvor_gpu_jobs_are_eligible() {
        let dir = PathBuf::from("/tmp/job");
        assert!(eligible(&request("nesvor", true, dir.clone())));
        assert!(!eligible(&request("nesvor", false, dir.clone())));
        assert!(!eligible(&request("sct", false, dir.clone())));
        assert!(!eligible(&request("sct", true, dir.clone())));
        assert!(!eligible(&request("histo2mri", true, dir.clone())));
        assert!(!eligible(&request("relion", true, dir)));
    }

    #[test]
    fn cache_key_separates_runners_images_and_updated_simg_files() {
        let a = cache_key(RunnerKind::Docker, "vnmd/nesvor_0.5.0@sha256:aaa", None);
        let b = cache_key(RunnerKind::Docker, "vnmd/nesvor_0.5.0@sha256:bbb", None);
        let c = cache_key(RunnerKind::Apptainer, "vnmd/nesvor_0.5.0@sha256:aaa", None);
        assert_eq!(a.len(), 32);
        assert_ne!(a, b);
        assert_ne!(a, c);

        let dir = tempfile::tempdir().unwrap();
        let simg = dir.path().join("nesvor.simg");
        std::fs::write(&simg, b"v1").unwrap();
        let k1 = cache_key(RunnerKind::Apptainer, simg.to_str().unwrap(), Some(&simg));
        std::fs::write(&simg, b"v2-longer").unwrap();
        let k2 = cache_key(RunnerKind::Apptainer, simg.to_str().unwrap(), Some(&simg));
        assert_ne!(k1, k2);
    }

    #[test]
    fn concurrent_prepare_skips_cache_until_first_lease_ends() {
        let data = tempfile::tempdir().unwrap();
        let job_dir = data.path().join("jobs/a");
        std::fs::create_dir_all(&job_dir).unwrap();
        let req = request("nesvor", true, job_dir);

        let first = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        let path = first.path().to_path_buf();
        std::fs::write(path.join("kernel.cubin"), b"compiled").unwrap();

        assert!(
            prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).is_none(),
            "second concurrent run must not share a locked cache"
        );

        first.finish(&Ok(RunOutcome::Exited(0)));

        let second = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        assert_eq!(second.path(), path);
        assert_eq!(
            std::fs::read(second.path().join("kernel.cubin")).unwrap(),
            b"compiled"
        );
        second.finish(&Ok(RunOutcome::Exited(0)));
    }

    #[test]
    fn cancelled_failed_or_crashed_runs_reset_the_cache_on_next_start() {
        let data = tempfile::tempdir().unwrap();
        let job_dir = data.path().join("jobs/a");
        std::fs::create_dir_all(&job_dir).unwrap();
        let req = request("nesvor", true, job_dir);

        // Cancelled job clears the cache.
        let lease = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        let entry = lease.path().join("partial");
        std::fs::write(&entry, b"truncated").unwrap();
        lease.finish(&Ok(RunOutcome::Cancelled));
        assert!(!entry.exists());

        // Dropped lease without finish (simulating server crash mid-write) leaves
        // `.dirty`, so the next prepare wipes any partial files.
        let lease = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        let entry = lease.path().join("partial-crash");
        std::fs::write(&entry, b"truncated").unwrap();
        drop(lease);
        assert!(entry.exists());

        let recovered = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        assert!(!entry.exists(), "dirty cache must be wiped before reuse");
        std::fs::write(recovered.path().join("good"), b"ok").unwrap();
        recovered.finish(&Ok(RunOutcome::Exited(0)));

        // GpuRefused (tool never started) keeps the previously valid cache.
        let refused = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        assert!(refused.path().join("good").is_file());
        refused.finish(&Ok(RunOutcome::GpuRefused("no gpu".into())));

        let after_refusal = prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).unwrap();
        assert!(after_refusal.path().join("good").is_file());
        after_refusal.finish(&Ok(RunOutcome::Exited(0)));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_unwritable_blocked_and_symlinked_cache_paths() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        // Regular file at <data-dir>/cuda-cache.
        let data = tempfile::tempdir().unwrap();
        let job_dir = data.path().join("jobs/a");
        std::fs::create_dir_all(&job_dir).unwrap();
        std::fs::write(data.path().join(DIR_NAME), b"file").unwrap();
        let req = request("nesvor", true, job_dir);
        assert!(prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).is_none());

        // Read-only <data-dir>/cuda-cache.
        let data = tempfile::tempdir().unwrap();
        let job_dir = data.path().join("jobs/a");
        std::fs::create_dir_all(&job_dir).unwrap();
        let root = data.path().join(DIR_NAME);
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o500)).unwrap();
        let req = request("nesvor", true, job_dir);
        assert!(prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).is_none());
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();

        // Symlinked <data-dir>/cuda-cache.
        let data = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let job_dir = data.path().join("jobs/a");
        std::fs::create_dir_all(&job_dir).unwrap();
        symlink(target.path(), data.path().join(DIR_NAME)).unwrap();
        let req = request("nesvor", true, job_dir);
        assert!(prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).is_none());

        // Symlinked per-image cache dir.
        let data = tempfile::tempdir().unwrap();
        let job_dir = data.path().join("jobs/a");
        std::fs::create_dir_all(&job_dir).unwrap();
        let root = data.path().join(DIR_NAME);
        std::fs::create_dir(&root).unwrap();
        let key = cache_key(RunnerKind::Docker, "img:1", None);
        symlink(target.path(), root.join(&key)).unwrap();
        let req = request("nesvor", true, job_dir);
        assert!(prepare(data.path(), RunnerKind::Docker, "img:1", None, &req).is_none());
    }
}
