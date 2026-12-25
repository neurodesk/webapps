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
    /// it after a cancel, a signal (exit > 128), or a runner error.
    pub fn finish(self, outcome: &io::Result<RunOutcome>) {
        let clean = matches!(
            outcome,
            Ok(RunOutcome::Exited(0..=128) | RunOutcome::GpuRefused(_) | RunOutcome::Failed { .. })
        );
        let _ = if clean {
            std::fs::remove_file(&self.dirty)
        } else {
            std::fs::remove_dir_all(&self.path)
        };
    }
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

/// Prepares the host cache folder; logs and returns `None` on error so the job
/// still runs without the cache.
pub fn prepare(
    data_dir: &Path,
    runner: RunnerKind,
    image: &str,
    request: &RunRequest,
) -> Option<ActiveCache> {
    if !eligible(request) {
        return None;
    }
    try_prepare(data_dir, runner, image)
        .map_err(|err| tracing::warn!(job = %request.job_id, %err, "running without CUDA cache"))
        .ok()
}

fn try_prepare(data_dir: &Path, runner: RunnerKind, image: &str) -> io::Result<ActiveCache> {
    let root = data_dir.join(DIR_NAME);
    ensure_dir(&root)?;
    let name = folder_name(runner, image);
    let dirty_name = format!("{name}.dirty");
    for entry in std::fs::read_dir(&root)?.flatten() {
        if entry.file_name() != name.as_str() && entry.file_name() != dirty_name.as_str() {
            let _ = if entry.file_type().is_ok_and(|k| k.is_dir()) {
                std::fs::remove_dir_all(entry.path())
            } else {
                std::fs::remove_file(entry.path())
            };
        }
    }
    let (path, dirty) = (root.join(&name), root.join(&dirty_name));
    if dirty.exists()
        && std::fs::remove_dir_all(&path).is_err_and(|e| e.kind() != io::ErrorKind::NotFound)
    {
        return Err(io::Error::other("cannot reset dirty CUDA cache"));
    }
    ensure_dir(&path)?;
    let probe = path.join(format!(".probe-{}", crate::api::new_job_id()));
    File::create_new(&probe)?;
    std::fs::remove_file(&probe)?;
    std::fs::write(&dirty, b"")?;
    Ok(ActiveCache { path, dirty })
}

fn ensure_dir(path: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let meta = std::fs::metadata(path)?;
            if !meta.is_dir() {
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
    fn switching_images_removes_unused_cache_folders() {
        let data = tempfile::tempdir().unwrap();
        let req = request("nesvor", true, data.path().join("jobs/a"));

        let first = prepare(
            data.path(),
            RunnerKind::Docker,
            "vnmd/nesvor_0.5.0@sha256:1111",
            &req,
        )
        .unwrap();
        let old_dir = first.path.clone();
        std::fs::write(old_dir.join("kernel.cubin"), b"old").unwrap();
        first.finish(&Ok(RunOutcome::Exited(0)));
        assert!(old_dir.is_dir());

        let second = prepare(
            data.path(),
            RunnerKind::Docker,
            "vnmd/nesvor_0.5.0@sha256:2222",
            &req,
        )
        .unwrap();
        assert_ne!(second.path, old_dir);
        assert!(
            !old_dir.exists(),
            "unused image cache folder should be removed"
        );
        second.finish(&Ok(RunOutcome::Exited(0)));
    }

    #[test]
    fn keeps_cache_on_tool_exit_and_drops_on_cancel_signal_or_crash() {
        let data = tempfile::tempdir().unwrap();
        let req = request("nesvor", true, data.path().join("jobs/a"));

        // Normal failure (e.g. OOM RuntimeError, exit 1) keeps the warm cache.
        let run = prepare(data.path(), RunnerKind::Docker, "img:1", &req).unwrap();
        let entry = run.path.join("compiled");
        std::fs::write(&entry, b"good").unwrap();
        run.finish(&Ok(RunOutcome::Exited(1)));
        assert!(entry.is_file(), "normal non-zero exit must keep the cache");

        // Signal kill (exit > 128, e.g. 137 = SIGKILL) drops the cache.
        let run = prepare(data.path(), RunnerKind::Docker, "img:1", &req).unwrap();
        assert!(entry.is_file());
        run.finish(&Ok(RunOutcome::Exited(137)));
        assert!(!entry.exists(), "signal kill must drop the cache");

        // Cancel drops the cache.
        let run = prepare(data.path(), RunnerKind::Docker, "img:1", &req).unwrap();
        std::fs::write(&entry, b"partial").unwrap();
        run.finish(&Ok(RunOutcome::Cancelled));
        assert!(!entry.exists(), "cancellation must drop the cache");

        // Server crash mid-run (dropped without finish) leaves `.dirty`, so the
        // next prepare wipes the folder before reuse.
        let run = prepare(data.path(), RunnerKind::Docker, "img:1", &req).unwrap();
        std::fs::write(&entry, b"truncated").unwrap();
        drop(run);
        assert!(entry.exists());

        let recovered = prepare(data.path(), RunnerKind::Docker, "img:1", &req).unwrap();
        assert!(!entry.exists(), "dirty cache must be wiped after a crash");
        recovered.finish(&Ok(RunOutcome::Exited(0)));
    }

    #[cfg(unix)]
    #[test]
    fn falls_back_when_cache_folder_cannot_be_created_or_written() {
        use std::os::unix::fs::PermissionsExt;

        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join(DIR_NAME), b"file").unwrap();
        let req = request("nesvor", true, data.path().join("jobs/a"));
        assert!(prepare(data.path(), RunnerKind::Docker, "img:1", &req).is_none());

        let data = tempfile::tempdir().unwrap();
        let root = data.path().join(DIR_NAME);
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o500)).unwrap();
        let req = request("nesvor", true, data.path().join("jobs/a"));
        assert!(prepare(data.path(), RunnerKind::Docker, "img:1", &req).is_none());
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}
