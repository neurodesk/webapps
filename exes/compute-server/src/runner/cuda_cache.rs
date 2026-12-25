//! Host-side NVIDIA CUDA code cache for NeSVoR GPU container jobs.
//!
//! Docker (`--rm`) and Apptainer (`--containall`) discard the NVIDIA driver's
//! compiled GPU code cache (default `$HOME/.nv/ComputeCache`) after every job.
//! Mounting `<data-dir>/cuda-cache/<image>` at `/cuda-cache` with
//! `CUDA_CACHE_PATH` keeps it across jobs without relying on `$HOME`.
//!
//! No per-cache lock is needed: `server::validate` requires `--parallel 1` for
//! Docker and Apptainer, and `instance::acquire` holds `server.lock` on
//! `<data-dir>`, so at most one job uses the cache at a time.

use std::fs::{DirBuilder, File};
use std::io;
use std::path::{Path, PathBuf};

use ring::digest::{digest, SHA256};

use super::{RunOutcome, RunRequest};
use crate::config::RunnerKind;

pub const DIR_NAME: &str = "cuda-cache";
pub const CONTAINER_PATH: &str = "/cuda-cache";
/// 512 MiB cap for `CUDA_CACHE_MAXSIZE` (NVIDIA's desktop/server default is
/// 1 GiB, embedded 256 MiB, max 4 GiB, older drivers 32 MiB).
pub const MAX_SIZE_BYTES: u64 = 512 * 1024 * 1024;

/// Prepared cache directory for one container run.
pub struct ActiveCache {
    pub path: PathBuf,
    dirty: PathBuf,
}

impl ActiveCache {
    /// Keeps the cache when the tool exited on its own or never started; drops
    /// it on a blocking thread after a cancel, a signal (exit > 128), or a
    /// runner error.
    pub async fn finish(self, outcome: &io::Result<RunOutcome>) {
        let clean = is_clean_outcome(outcome);
        let _ = tokio::task::spawn_blocking(move || self.finish_sync(clean)).await;
    }

    fn finish_sync(self, clean: bool) {
        let (target, result) = if clean {
            (&self.dirty, std::fs::remove_file(&self.dirty))
        } else {
            (&self.path, std::fs::remove_dir_all(&self.path))
        };
        if let Err(err) = result {
            if err.kind() != io::ErrorKind::NotFound {
                tracing::warn!(
                    path = %target.display(),
                    %err,
                    "could not update CUDA cache after job"
                );
            }
        }
    }
}

fn is_clean_outcome(outcome: &io::Result<RunOutcome>) -> bool {
    matches!(
        outcome,
        Ok(RunOutcome::Exited(0..=128) | RunOutcome::GpuRefused(_) | RunOutcome::Failed { .. })
    )
}

/// Container flags (`--env` and bind mount) for an active cache directory.
pub fn mount_args(bind_flag: &str, dir: &Path) -> [String; 6] {
    [
        "--env".into(),
        format!("CUDA_CACHE_PATH={CONTAINER_PATH}"),
        "--env".into(),
        format!("CUDA_CACHE_MAXSIZE={MAX_SIZE_BYTES}"),
        bind_flag.into(),
        format!("{}:{CONTAINER_PATH}", dir.display()),
    ]
}

/// Only NeSVoR GPU jobs use the cache; SCT is CPU-only and histo2mri has no
/// measured startup compilation delay.
pub fn eligible(request: &RunRequest) -> bool {
    request.gpu && request.job.tool == "nesvor"
}

/// Readable folder name for `(runner, image)` with a short hash suffix so
/// different digests or replaced `.simg` files get separate folders.
pub fn folder_name(runner: RunnerKind, image: &str) -> String {
    let base = image.split('@').next().unwrap_or(image);
    let tail = base.rsplit(['/', '\\']).next().unwrap_or(base);
    let clean: String = tail
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .take(40)
        .collect();
    let label = clean.trim_matches(['-', '.']);
    let mut key = format!("{}\0{image}", runner.id());
    if runner == RunnerKind::Apptainer {
        if let Ok(meta) = std::fs::metadata(image) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs());
            key.push_str(&format!("\0{}:{mtime}", meta.len()));
        }
    }
    let suffix: String = digest(&SHA256, key.as_bytes()).as_ref()[..6]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if label.is_empty() {
        format!("{}-{suffix}", runner.id())
    } else {
        format!("{}-{label}-{suffix}", runner.id())
    }
}

/// Prepares the host cache folder on a blocking thread; logs and returns `None`
/// if it cannot be created or written so the job runs without the cache.
pub async fn prepare(
    data_dir: PathBuf,
    runner: RunnerKind,
    image: String,
    request: &RunRequest,
) -> Option<ActiveCache> {
    if !eligible(request) {
        return None;
    }
    let job_id = request.job_id.clone();
    tokio::task::spawn_blocking(move || prepare_sync(&data_dir, runner, &image, &job_id))
        .await
        .ok()
        .flatten()
}

fn prepare_sync(
    data_dir: &Path,
    runner: RunnerKind,
    image: &str,
    job_id: &str,
) -> Option<ActiveCache> {
    try_prepare(data_dir, runner, image)
        .map_err(|err| tracing::warn!(job = %job_id, %err, "running without CUDA cache"))
        .ok()
}

fn try_prepare(data_dir: &Path, runner: RunnerKind, image: &str) -> io::Result<ActiveCache> {
    let root = data_dir.join(DIR_NAME);
    ensure_dir(&root)?;
    let name = folder_name(runner, image);
    let (path, dirty) = (root.join(&name), root.join(format!("{name}.dirty")));
    if matches!(std::fs::symlink_metadata(&path), Ok(meta) if meta.file_type().is_symlink()) {
        return Err(io::Error::other("cache path is a symlink"));
    }
    match std::fs::symlink_metadata(&dirty) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(io::Error::other("dirty marker is not a regular file"));
        }
        Ok(_) => {
            if std::fs::remove_dir_all(&path).is_err_and(|e| e.kind() != io::ErrorKind::NotFound) {
                return Err(io::Error::other("cannot reset dirty CUDA cache"));
            }
            std::fs::remove_file(&dirty)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    ensure_dir(&path)?;
    let probe = path.join(format!(".probe-{}", crate::api::new_job_id()));
    File::create_new(&probe)?;
    std::fs::remove_file(&probe)?;
    File::create_new(&dirty)?;
    Ok(ActiveCache { path, dirty })
}

fn ensure_dir(path: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let meta = std::fs::symlink_metadata(path)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(io::Error::other("cache path is not a directory"));
            }
            #[cfg(unix)]
            if std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o700 != 0o700 {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            Ok(())
        }
        Err(e) => Err(e),
    }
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
    fn folder_name_is_readable_and_separates_images() {
        let a = folder_name(RunnerKind::Docker, "vnmd/nesvor_0.5.0@sha256:aaaa");
        let b = folder_name(RunnerKind::Docker, "vnmd/nesvor_0.5.0@sha256:bbbb");
        assert!(a.starts_with("docker-nesvor_0.5.0-"), "{a}");
        assert_ne!(a, b);

        let dir = tempfile::tempdir().unwrap();
        let simg = dir.path().join("nesvor_0.5.0.simg");
        std::fs::write(&simg, b"v1").unwrap();
        let k1 = folder_name(RunnerKind::Apptainer, simg.to_str().unwrap());
        assert!(k1.starts_with("apptainer-nesvor_0.5.0.simg-"), "{k1}");
        std::fs::write(&simg, b"v2-longer").unwrap();
        let k2 = folder_name(RunnerKind::Apptainer, simg.to_str().unwrap());
        assert_ne!(k1, k2);
    }

    #[test]
    fn keeps_other_files_and_other_image_caches_untouched() {
        let data = tempfile::tempdir().unwrap();
        let root = data.path().join(DIR_NAME);
        std::fs::create_dir(&root).unwrap();
        let unrelated = root.join("notes.txt");
        std::fs::write(&unrelated, b"keep me").unwrap();

        let first = prepare_sync(
            data.path(),
            RunnerKind::Docker,
            "vnmd/nesvor_0.5.0@sha256:1111",
            "j1",
        )
        .unwrap();
        let first_file = first.path.join("kernel.cubin");
        std::fs::write(&first_file, b"v1").unwrap();
        first.finish_sync(true);

        let second = prepare_sync(
            data.path(),
            RunnerKind::Docker,
            "vnmd/nesvor_0.5.0@sha256:2222",
            "j2",
        )
        .unwrap();
        assert_ne!(second.path, first_file.parent().unwrap());
        second.finish_sync(true);

        assert_eq!(std::fs::read(&unrelated).unwrap(), b"keep me");
        assert_eq!(std::fs::read(&first_file).unwrap(), b"v1");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_cache_paths_skip_the_cache_and_leave_targets_untouched() {
        use std::os::unix::fs::symlink;

        // Symlinked <data-dir>/cuda-cache skips the cache and leaves target files untouched.
        let data = tempfile::tempdir().unwrap();
        let target_root = tempfile::tempdir().unwrap();
        symlink(target_root.path(), data.path().join(DIR_NAME)).unwrap();
        let unrelated = target_root.path().join("keep.txt");
        let other_dir = target_root.path().join("docker-other-123456789abc");
        std::fs::write(&unrelated, b"untouched").unwrap();
        std::fs::create_dir(&other_dir).unwrap();
        std::fs::write(other_dir.join("cached"), b"other").unwrap();

        assert!(prepare_sync(data.path(), RunnerKind::Docker, "img:1", "j1").is_none());
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"untouched");
        assert_eq!(std::fs::read(other_dir.join("cached")).unwrap(), b"other");

        // Symlinked image cache dir skips the cache and leaves its target untouched,
        // even when a regular `.dirty` marker is also present.
        let data = tempfile::tempdir().unwrap();
        let root = data.path().join(DIR_NAME);
        std::fs::create_dir(&root).unwrap();
        let target_img = tempfile::tempdir().unwrap();
        std::fs::write(target_img.path().join("keep"), b"stay").unwrap();
        let img_name = folder_name(RunnerKind::Docker, "img:1");
        let img_link = root.join(&img_name);
        symlink(target_img.path(), &img_link).unwrap();
        assert!(prepare_sync(data.path(), RunnerKind::Docker, "img:1", "j1").is_none());
        std::fs::write(root.join(format!("{img_name}.dirty")), b"").unwrap();
        assert!(prepare_sync(data.path(), RunnerKind::Docker, "img:1", "j2").is_none());
        assert!(
            std::fs::symlink_metadata(&img_link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "linked image folder must not be removed during dirty recovery"
        );
        assert_eq!(
            std::fs::read(target_img.path().join("keep")).unwrap(),
            b"stay"
        );

        // A `.dirty` symlink pointing to an existing file leaves that file unchanged.
        let outside = tempfile::tempdir().unwrap();
        let precious = outside.path().join("precious.txt");
        std::fs::write(&precious, b"do not truncate").unwrap();
        let dirty_link = root.join(format!(
            "{}.dirty",
            folder_name(RunnerKind::Docker, "img:2")
        ));
        symlink(&precious, &dirty_link).unwrap();

        assert!(prepare_sync(data.path(), RunnerKind::Docker, "img:2", "j2").is_none());
        assert_eq!(std::fs::read(&precious).unwrap(), b"do not truncate");
    }

    #[tokio::test]
    async fn keeps_cache_on_tool_exit_and_drops_on_cancel_signal_or_crash() {
        let data = tempfile::tempdir().unwrap();
        let req = request("nesvor", true, data.path().join("jobs/a"));
        let open = || async {
            prepare(
                data.path().to_path_buf(),
                RunnerKind::Docker,
                "img:1".into(),
                &req,
            )
            .await
            .unwrap()
        };

        // Normal failure (e.g. OOM RuntimeError, exit 1) keeps the warm cache.
        let run = open().await;
        let entry = run.path.join("compiled");
        std::fs::write(&entry, b"good").unwrap();
        run.finish(&Ok(RunOutcome::Exited(1))).await;
        assert!(entry.is_file(), "normal non-zero exit must keep the cache");

        // Signal kill (exit > 128, e.g. 137 = SIGKILL) drops the cache.
        let run = open().await;
        assert!(entry.is_file());
        run.finish(&Ok(RunOutcome::Exited(137))).await;
        assert!(!entry.exists(), "signal kill must drop the cache");

        // Cancel drops the cache.
        let run = open().await;
        std::fs::write(&entry, b"partial").unwrap();
        run.finish(&Ok(RunOutcome::Cancelled)).await;
        assert!(!entry.exists(), "cancellation must drop the cache");

        // Server crash mid-run (dropped without finish) leaves `.dirty`, so the
        // next prepare wipes the folder before reuse.
        let run = open().await;
        std::fs::write(&entry, b"truncated").unwrap();
        drop(run);
        assert!(entry.exists());

        let recovered = open().await;
        assert!(!entry.exists(), "dirty cache must be wiped after a crash");
        recovered.finish(&Ok(RunOutcome::Exited(0))).await;
    }

    #[cfg(unix)]
    #[test]
    fn falls_back_when_cache_folder_cannot_be_created_or_written() {
        use std::os::unix::fs::PermissionsExt;

        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join(DIR_NAME), b"file").unwrap();
        assert!(prepare_sync(data.path(), RunnerKind::Docker, "img:1", "j1").is_none());

        let data = tempfile::tempdir().unwrap();
        let root = data.path().join(DIR_NAME);
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o500)).unwrap();
        assert!(prepare_sync(data.path(), RunnerKind::Docker, "img:1", "j1").is_none());
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}
