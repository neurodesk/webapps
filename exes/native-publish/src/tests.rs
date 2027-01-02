use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT: AtomicU64 = AtomicU64::new(0);

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        loop {
            let path = std::env::temp_dir().join(format!(
                "native-publication-contract-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&path) {
                Ok(()) => return Self(path),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{e}"),
            }
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn temp(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{}.partial", std::process::id()));
    PathBuf::from(name)
}

#[test]
fn publishes_exact_bytes_and_cleans_temporaries() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    let log = scratch.path("log");
    let report = scratch.path("report");
    publish(
        &[
            (&image, vec![0, 255, 42]),
            (&log, vec![]),
            (&report, b"json\n".to_vec()),
        ],
        false,
    )
    .unwrap();
    assert_eq!(fs::read(&image).unwrap(), [0, 255, 42]);
    assert!(fs::read(&log).unwrap().is_empty());
    assert_eq!(fs::read(&report).unwrap(), b"json\n");
    assert!(!temp(&image).exists());
    assert!(!temp(&log).exists());
    assert!(!temp(&report).exists());
}

#[test]
fn refuses_existing_destination_without_clobbering() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    fs::write(&image, b"original").unwrap();
    assert!(publish(&[(&image, b"new".to_vec())], false).is_err());
    assert_eq!(fs::read(&image).unwrap(), b"original");
    assert!(!temp(&image).exists());
}

#[test]
fn later_collision_rolls_back_new_destinations() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    let report = scratch.path("report");
    fs::write(&report, b"original").unwrap();
    assert!(publish(&[(&image, vec![1]), (&report, vec![2])], false).is_err());
    assert!(!image.exists());
    assert_eq!(fs::read(&report).unwrap(), b"original");
    assert!(!temp(&image).exists());
    assert!(!temp(&report).exists());
}

#[test]
fn force_later_failure_retains_earlier_replacement() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    let report = scratch.path("report");
    fs::write(&image, b"original").unwrap();
    fs::create_dir(&report).unwrap();
    assert!(publish(&[(&image, b"new".to_vec()), (&report, vec![2])], true).is_err());
    assert_eq!(fs::read(&image).unwrap(), b"new");
    assert!(report.is_dir());
    assert!(!temp(&image).exists());
    assert!(!temp(&report).exists());
}

#[test]
fn force_publication_order_is_supplied_by_caller() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    let report = scratch.path("report");
    fs::create_dir(&image).unwrap();
    assert!(publish(&[(&report, b"json".to_vec()), (&image, vec![2])], true).is_err());
    assert_eq!(fs::read(&report).unwrap(), b"json");
    assert!(image.is_dir());
    assert!(!temp(&image).exists());
    assert!(!temp(&report).exists());
}

#[test]
fn staging_failure_publishes_nothing_and_cleans_owned_files() {
    let scratch = Scratch::new();
    let image = scratch.path("created/image");
    let blocked = scratch.path("blocked");
    fs::write(&blocked, b"parent is a file").unwrap();
    let report = blocked.join("report");
    assert!(publish(&[(&image, vec![1]), (&report, vec![2])], true).is_err());
    assert!(!image.exists());
    assert!(!temp(&image).exists());
    assert!(image.parent().unwrap().is_dir());
    assert_eq!(fs::read(&blocked).unwrap(), b"parent is a file");
}

#[test]
fn failed_open_preserves_preexisting_temporary() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    let report = scratch.path("report");
    fs::write(temp(&report), b"someone else's temporary").unwrap();
    assert!(publish(&[(&image, vec![1]), (&report, vec![2])], false).is_err());
    assert!(!image.exists());
    assert!(!report.exists());
    assert!(!temp(&image).exists());
    assert_eq!(
        fs::read(temp(&report)).unwrap(),
        b"someone else's temporary"
    );
}

#[test]
fn failed_writes_clean_created_temporaries_before_publication() {
    for failing_write in [1, 2] {
        for force in [false, true] {
            let scratch = Scratch::new();
            let image = scratch.path("image");
            let report = scratch.path("report");
            if force {
                fs::write(&image, b"original image").unwrap();
                fs::write(&report, b"original report").unwrap();
            }
            let mut calls = 0;
            let error = publish_with_writer(
                &[
                    (&image, b"new image".to_vec()),
                    (&report, b"new report".to_vec()),
                ],
                force,
                |file, data| {
                    calls += 1;
                    if calls == failing_write {
                        file.write_all(b"prefix")?;
                        return Err(io::Error::other("injected write failure"));
                    }
                    file.write_all(data)
                },
            )
            .unwrap_err();
            let failed = if failing_write == 1 { &image } else { &report };
            assert_eq!(
                error,
                format!(
                    "Cannot write {}: injected write failure",
                    temp(failed).display()
                )
            );
            assert_eq!(calls, failing_write);
            assert!(!temp(&image).exists());
            assert!(!temp(&report).exists());
            if force {
                assert_eq!(fs::read(&image).unwrap(), b"original image");
                assert_eq!(fs::read(&report).unwrap(), b"original report");
            } else {
                assert!(!image.exists());
                assert!(!report.exists());
            }
        }
    }
}

#[test]
fn first_open_collision_preserves_stale_temporary() {
    let scratch = Scratch::new();
    let path = scratch.path("image");
    fs::write(temp(&path), b"stale").unwrap();
    let error = publish(&[(&path, vec![1])], true).unwrap_err();
    assert!(error.starts_with(&format!("Cannot write {}: ", temp(&path).display())));
    assert_eq!(fs::read(temp(&path)).unwrap(), b"stale");
    assert!(!path.exists());
}

#[test]
fn duplicate_destination_refuses_staging_and_cleans_owned_temporary() {
    let scratch = Scratch::new();
    let path = scratch.path("image");
    let error = publish(&[(&path, vec![1]), (&path, vec![2])], false).unwrap_err();
    assert!(error.starts_with(&format!("Cannot write {}: ", temp(&path).display())));
    assert!(!path.exists());
    assert!(!temp(&path).exists());
}

#[test]
fn stages_every_file_before_any_destination_is_published() {
    let scratch = Scratch::new();
    let image = scratch.path("image");
    let report = scratch.path("report");
    let mut calls = 0;
    publish_with_writer(
        &[(&image, vec![1]), (&report, vec![2])],
        false,
        |file, data| {
            calls += 1;
            assert!(!image.exists());
            assert!(!report.exists());
            if calls == 2 {
                assert_eq!(fs::read(temp(&image)).unwrap(), [1]);
            }
            file.write_all(data)
        },
    )
    .unwrap();
    assert_eq!(calls, 2);
    assert_eq!(fs::read(&image).unwrap(), [1]);
    assert_eq!(fs::read(&report).unwrap(), [2]);
    assert!(!temp(&image).exists());
    assert!(!temp(&report).exists());
}

#[test]
fn destination_created_during_staging_is_preserved_and_prior_link_is_rolled_back() {
    let scratch = Scratch::new();
    let first = scratch.path("report");
    let second = scratch.path("image");
    let mut calls = 0;
    let error = publish_with_writer(
        &[(&first, vec![1]), (&second, vec![2])],
        false,
        |file, data| {
            calls += 1;
            if calls == 2 {
                fs::write(&second, b"racing destination")?;
            }
            file.write_all(data)
        },
    )
    .unwrap_err();
    assert!(error.starts_with(&format!("Cannot write {}: ", second.display())));
    assert!(!first.exists());
    assert_eq!(fs::read(&second).unwrap(), b"racing destination");
    assert!(!temp(&first).exists());
    assert!(!temp(&second).exists());
}

#[test]
fn parent_failure_keeps_bare_error_category() {
    let scratch = Scratch::new();
    let blocked = scratch.path("blocked");
    fs::write(&blocked, b"file").unwrap();
    let path = blocked.join("image");
    let expected = fs::create_dir_all(&blocked).unwrap_err().to_string();
    assert_eq!(publish(&[(&path, vec![1])], false).unwrap_err(), expected);
    assert_eq!(fs::read(&blocked).unwrap(), b"file");
}

#[cfg(unix)]
#[test]
fn native_paths_preserve_bytes_and_filesystem_refusals() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    let scratch = Scratch::new();
    let path = scratch.0.join(OsString::from_vec(b"image-\xff".to_vec()));
    let native_temp = temp(&path);
    match fs::write(&path, []) {
        Ok(()) => fs::remove_file(&path).unwrap(),
        Err(error) if cfg!(target_os = "macos") && error.raw_os_error() == Some(92) => {
            assert_eq!(
                publish(&[(&path, vec![0, 255])], false).unwrap_err(),
                format!("Cannot write {}: {error}", native_temp.display())
            );
            assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), 0);
            return;
        }
        Err(error) => panic!("{error}"),
    }
    let mut calls = 0;
    publish_with_writer(&[(&path, vec![0, 255])], false, |file, data| {
        calls += 1;
        assert!(native_temp.is_file());
        file.write_all(data)
    })
    .unwrap();
    assert_eq!(calls, 1);
    assert_eq!(fs::read(&path).unwrap(), [0, 255]);
    assert!(!native_temp.exists());
    fs::write(&native_temp, b"stale native temporary").unwrap();
    let error = publish(&[(&path, vec![2])], true).unwrap_err();
    assert!(error.starts_with(&format!("Cannot write {}: ", native_temp.display())));
    assert_eq!(fs::read(&native_temp).unwrap(), b"stale native temporary");
    assert_eq!(fs::read(&path).unwrap(), [0, 255]);
    assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), 2);
}

#[test]
fn force_replaces_every_existing_file_in_a_successful_batch() {
    let scratch = Scratch::new();
    let first = scratch.path("report");
    let second = scratch.path("image");
    fs::write(&first, b"old report").unwrap();
    fs::write(&second, b"old image").unwrap();
    publish(
        &[
            (&first, b"new report".to_vec()),
            (&second, b"new image".to_vec()),
        ],
        true,
    )
    .unwrap();
    assert_eq!(fs::read(&first).unwrap(), b"new report");
    assert_eq!(fs::read(&second).unwrap(), b"new image");
    assert!(!temp(&first).exists());
    assert!(!temp(&second).exists());
}

#[test]
fn bare_relative_filename_has_empty_parent_and_succeeds() {
    assert_eq!(Path::new("output.nii.gz").parent(), Some(Path::new("")));
    assert!(ensure_parent_dir(Path::new("output.nii.gz")).is_ok());
}

#[cfg(unix)]
#[test]
fn force_writes_to_dev_null_without_replacing_device() {
    let dev_null = Path::new("/dev/null");
    publish(&[(dev_null, b"discarded".to_vec())], true).unwrap();
    let meta = fs::metadata(dev_null).unwrap();
    assert!(!meta.is_file() && !meta.is_dir());
}

#[cfg(unix)]
#[test]
fn force_follows_symlink_and_preserves_link_while_no_force_refuses() {
    use std::os::unix::fs::symlink;
    let scratch = Scratch::new();
    let target = scratch.path("target.nii.gz");
    let link = scratch.path("link.nii.gz");
    fs::write(&target, b"original").unwrap();
    symlink(&target, &link).unwrap();

    // Without force, refuses to overwrite through an existing symlink.
    assert!(publish(&[(&link, b"blocked".to_vec())], false).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"original");
    assert!(fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());

    // With force, updates target contents and keeps the symlink intact.
    publish(&[(&link, b"updated".to_vec())], true).unwrap();
    assert!(fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(fs::read(&target).unwrap(), b"updated");
    assert!(!temp(&target).exists());
    assert!(!temp(&link).exists());
}

#[cfg(unix)]
#[test]
fn force_updates_writable_file_in_read_only_directory() {
    use std::os::unix::fs::PermissionsExt;
    let scratch = Scratch::new();
    let ro_dir = scratch.path("readonly");
    fs::create_dir(&ro_dir).unwrap();
    let file = ro_dir.join("out.bin");
    fs::write(&file, b"before").unwrap();
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).unwrap();
    let result = publish(&[(&file, b"after".to_vec())], true);
    // Restore permissions before asserting so Scratch Drop always cleans up.
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o755)).unwrap();
    result.unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"after");
}

#[cfg(unix)]
#[test]
fn force_writes_through_pipe_fd_without_following_proc_pipe_link() {
    use std::io::Read;
    use std::os::unix::io::AsRawFd;
    use std::process::{Command, Stdio};

    let mut child = Command::new("cat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let stdin = child.stdin.take().unwrap();
    let fd_path = PathBuf::from(format!("/dev/fd/{}", stdin.as_raw_fd()));
    if !fd_path.exists() {
        let _ = child.kill();
        let _ = child.wait();
        return;
    }
    publish(&[(fd_path.as_path(), b"piped payload".to_vec())], true).unwrap();
    drop(stdin);
    let mut got = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut got).unwrap();
    assert!(child.wait().unwrap().success());
    assert_eq!(got, b"piped payload");
}

#[test]
fn force_falls_back_to_direct_write_on_ebusy_and_exdev_rename() {
    for kind in [ErrorKind::ResourceBusy, ErrorKind::CrossesDevices] {
        let scratch = Scratch::new();
        let target = scratch.path("bind-mounted.bin");
        fs::write(&target, b"old content").unwrap();
        publish_with_ops(
            &[(&target, b"new content".to_vec())],
            true,
            |file, data| file.write_all(data),
            |_from, _to| Err(io::Error::new(kind, "simulated mount rename error")),
        )
        .unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new content");
        assert!(!temp(&target).exists());
    }
}

#[cfg(unix)]
#[test]
fn force_preserves_existing_file_permissions_on_overwrite() {
    use std::os::unix::fs::PermissionsExt;
    let scratch = Scratch::new();
    let target = scratch.path("private.nii.gz");
    fs::write(&target, b"secret v1").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
    publish(&[(&target, b"secret v2".to_vec())], true).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"secret v2");
    assert_eq!(
        fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
}
