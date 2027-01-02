use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
};

/// Stage every buffer before publishing destinations in caller order.
/// Without force, refuse existing destinations (including symlinks) and roll back
/// destinations created by this call on failure. With force, resolve symlinks,
/// write directly to existing non-regular special files (e.g. `/dev/null`, FIFOs)
/// or existing writable files in read-only directories / single-file bind mounts,
/// and use native rename semantics for regular files (retaining earlier
/// replacements on later failure). Created directories remain.
/// Temporary cleanup is best effort and never replaces an operation error.
pub fn publish(files: &[(&Path, Vec<u8>)], force: bool) -> Result<(), String> {
    publish_with_writer(files, force, |file, data| file.write_all(data))
}

struct Temporary {
    path: PathBuf,
}

impl Temporary {
    fn create(destination: &Path) -> Result<(Self, File), io::Error> {
        let mut name = destination.as_os_str().to_owned();
        name.push(format!(".{}.partial", std::process::id()));
        let path = PathBuf::from(name);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        Ok((Self { path }, file))
    }

    fn temp_path(destination: &Path) -> PathBuf {
        let mut name = destination.as_os_str().to_owned();
        name.push(format!(".{}.partial", std::process::id()));
        PathBuf::from(name)
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Resolves symlinks for `force` writes without failing when the final link target does not
/// exist yet, so symlinked output paths update the target and keep the symlink intact.
fn resolve_force_target(path: &Path) -> Result<PathBuf, String> {
    let mut current = path.to_path_buf();
    for _ in 0..40 {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&current)
                    .map_err(|e| format!("Cannot write {}: {e}", current.display()))?;
                current = if target.is_absolute() {
                    target
                } else {
                    match current.parent() {
                        Some(parent) if !parent.as_os_str().is_empty() => parent.join(target),
                        _ => target,
                    }
                };
            }
            _ => return Ok(current),
        }
    }
    Err(format!(
        "Cannot write {}: too many levels of symbolic links",
        path.display()
    ))
}

enum StagedTarget {
    Temp { target: PathBuf, temp: Temporary },
    DirectSpecial { target: PathBuf },
    DirectRegular { target: PathBuf },
}

fn is_rename_fallback_error(err: &io::Error) -> bool {
    #[cfg(unix)]
    {
        matches!(
            err.kind(),
            ErrorKind::CrossesDevices | ErrorKind::ResourceBusy
        ) || matches!(err.raw_os_error(), Some(16) | Some(18))
    }
    #[cfg(not(unix))]
    {
        matches!(
            err.kind(),
            ErrorKind::CrossesDevices | ErrorKind::ResourceBusy
        )
    }
}

fn publish_with_writer(
    files: &[(&Path, Vec<u8>)],
    force: bool,
    write: impl FnMut(&mut File, &[u8]) -> io::Result<()>,
) -> Result<(), String> {
    publish_with_ops(files, force, write, |from, to| fs::rename(from, to))
}

fn publish_with_ops(
    files: &[(&Path, Vec<u8>)],
    force: bool,
    mut write: impl FnMut(&mut File, &[u8]) -> io::Result<()>,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Result<(), String> {
    let mut staged = Vec::with_capacity(files.len());
    let mut published: Vec<PathBuf> = Vec::new();
    let result = (|| {
        for (path, data) in files {
            // Check special files (pipes, /dev/stdout, /dev/fd/*, /dev/null, FIFOs) BEFORE
            // resolving symlinks so `/dev/stdout` -> `/proc/self/fd/1` -> `pipe:[N]` is never
            // followed as a filesystem path.
            if force {
                if let Ok(meta) = fs::metadata(path) {
                    if !meta.is_file() && !meta.is_dir() {
                        staged.push(StagedTarget::DirectSpecial {
                            target: (*path).to_path_buf(),
                        });
                        continue;
                    }
                }
            }
            let target = if force {
                resolve_force_target(path)?
            } else {
                (*path).to_path_buf()
            };
            ensure_parent_dir(&target)?;
            match Temporary::create(&target) {
                Ok((temp, mut file)) => {
                    if force {
                        if let Ok(meta) = fs::metadata(&target) {
                            if meta.is_file() && !meta.permissions().readonly() {
                                let _ = file.set_permissions(meta.permissions());
                            }
                        }
                    }
                    write(&mut file, data)
                        .map_err(|e| format!("Cannot write {}: {e}", temp.path.display()))?;
                    staged.push(StagedTarget::Temp { target, temp });
                }
                Err(err)
                    if force
                        && matches!(
                            err.kind(),
                            ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem
                        )
                        && fs::metadata(&target).is_ok_and(|m| m.is_file()) =>
                {
                    staged.push(StagedTarget::DirectRegular { target });
                }
                Err(err) => {
                    return Err(format!(
                        "Cannot write {}: {err}",
                        Temporary::temp_path(&target).display()
                    ));
                }
            }
        }
        for ((_, data), entry) in files.iter().zip(&staged) {
            match entry {
                StagedTarget::Temp { target, temp } => {
                    if force {
                        if let Err(err) = rename(&temp.path, target) {
                            if is_rename_fallback_error(&err)
                                && fs::metadata(target).is_ok_and(|m| m.is_file())
                            {
                                let mut file = OpenOptions::new()
                                    .write(true)
                                    .truncate(true)
                                    .open(target)
                                    .map_err(|e| {
                                        format!("Cannot write {}: {e}", target.display())
                                    })?;
                                write(&mut file, data).map_err(|e| {
                                    format!("Cannot write {}: {e}", target.display())
                                })?;
                            } else {
                                return Err(format!("Cannot write {}: {err}", target.display()));
                            }
                        }
                    } else {
                        fs::hard_link(&temp.path, target)
                            .map_err(|e| format!("Cannot write {}: {e}", target.display()))?;
                    }
                    published.push(target.clone());
                }
                StagedTarget::DirectSpecial { target } => {
                    let mut file = OpenOptions::new()
                        .write(true)
                        .open(target)
                        .map_err(|e| format!("Cannot write {}: {e}", target.display()))?;
                    write(&mut file, data)
                        .map_err(|e| format!("Cannot write {}: {e}", target.display()))?;
                }
                StagedTarget::DirectRegular { target } => {
                    let mut file = OpenOptions::new()
                        .write(true)
                        .truncate(true)
                        .open(target)
                        .map_err(|e| format!("Cannot write {}: {e}", target.display()))?;
                    write(&mut file, data)
                        .map_err(|e| format!("Cannot write {}: {e}", target.display()))?;
                }
            }
        }
        Ok(())
    })();
    if result.is_err() && !force {
        for path in published {
            let _ = fs::remove_file(path);
        }
    }
    result
}

#[cfg(test)]
mod tests;
