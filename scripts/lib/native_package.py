"""Shared primitives for building and verifying deterministic portable native archives.

Used by exes/node-cli/scripts/portable_release.py, exes/synthsr/scripts/portable_release.py,
exes/qiba-msk/scripts/portable_release.py, scripts/package-greedy.py, and
scripts/package-syncro.py. Python standard library only so Rust-only runners
without Node.js can import it directly.
"""

from __future__ import annotations

from contextlib import contextmanager
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import Callable, Iterable
import zipfile

import linux_abi
import scanner_descriptor

VERSION_PATTERN = re.compile(r"[0-9]+(?:\.[0-9A-Za-z_-]+)+")
TARGET_HOSTS = {
    "linux-x64": ("Linux", "x86_64"),
    "windows-x64": ("Windows", "AMD64"),
    "macos-arm64": ("Darwin", "arm64"),
}


def canonical_json_bytes(value: object) -> bytes:
    return (json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")


def write_canonical_json(path: Path, value: object) -> Path:
    path = Path(path)
    path.write_bytes(canonical_json_bytes(value))
    return path


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_sha256_file(archive: Path, digest: str | None = None, *, chmod_mode: int | None = None) -> tuple[Path, str]:
    archive = Path(archive)
    actual = digest or sha256_file(archive)
    checksum_path = archive.with_name(archive.name + ".sha256")
    # Write raw UTF-8 bytes so Windows runners always produce portable LF line endings.
    checksum_path.write_bytes(f"{actual}  {archive.name}\n".encode("utf-8"))
    if chmod_mode is not None:
        archive.chmod(chmod_mode)
        checksum_path.chmod(chmod_mode)
    return checksum_path, actual


def verify_sha256_file(archive: Path, *, check_name: bool = True) -> str:
    archive = Path(archive)
    checksum_path = archive.with_name(archive.name + ".sha256")
    fields = checksum_path.read_text(encoding="utf-8").split()
    if check_name and (len(fields) != 2 or fields[1] != archive.name):
        raise ValueError("checksum file names a different archive")
    if not fields:
        raise ValueError(f"empty checksum file: {checksum_path}")
    expected = fields[0]
    actual = sha256_file(archive)
    if actual != expected:
        raise ValueError(f"SHA-256 mismatch for {archive.name}: expected {expected}, got {actual}")
    return actual


def read_cargo_version(cargo_toml: Path) -> str:
    text = Path(cargo_toml).read_text(encoding="utf-8")
    package = text.split("[package]", 1)[1].split("[", 1)[0]
    match = re.search(r'^version\s*=\s*"([^"]+)"\s*$', package, re.MULTILINE)
    if not match or not VERSION_PATTERN.fullmatch(match.group(1)):
        raise ValueError("Cargo package version is missing or invalid")
    return match.group(1)


def host_target() -> str:
    system = {
        "win32": "windows",
        "darwin": "macos",
    }.get(sys.platform, "linux" if sys.platform.startswith("linux") else sys.platform)
    machine = platform.machine().lower()
    architecture = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}.get(machine, machine)
    return f"{system}-{architecture}"


def assert_native_host(target: str) -> None:
    if target in TARGET_HOSTS:
        expected_os, expected_arch = TARGET_HOSTS[target]
        if (platform.system(), platform.machine()) == (expected_os, expected_arch):
            return
    host = host_target()
    if host != target:
        raise ValueError(f"{target} must be packaged on a matching host, not {host}")


@contextmanager
def retrying_tempdir(prefix: str, *, sleep: Callable[[float], None] | None = None):
    """TemporaryDirectory context manager that retries Windows WinError 32 sharing violations."""
    sleep_fn = sleep or time.sleep
    directory = tempfile.TemporaryDirectory(prefix=prefix)
    try:
        yield Path(directory.name)
    finally:
        for attempt in range(6):
            try:
                directory.cleanup()
                break
            except PermissionError as error:
                if getattr(error, "winerror", None) != 32 or attempt == 5:
                    raise
                sleep_fn(0.1 * 2 ** attempt)


def create_manifest(
    root: Path,
    version: str,
    target: str,
    *,
    recursive: bool = True,
    reject_symlinks: bool = True,
) -> dict:
    root = Path(root)
    iterator = sorted(root.rglob("*") if recursive else root.iterdir())
    files = []
    for path in iterator:
        if path.is_symlink():
            if reject_symlinks:
                raise ValueError(f"portable archives cannot contain a symlink: {path}")
            continue
        if not path.is_file():
            continue
        relative = path.relative_to(root).as_posix()
        if relative == "manifest.json":
            continue
        if relative.startswith("../") or relative.startswith("/"):
            raise ValueError(f"archive path escapes its root: {relative}")
        files.append({
            "path": relative,
            "bytes": path.stat().st_size,
            "sha256": sha256_file(path),
        })
    return {"schema": 1, "version": version, "target": target, "files": files}


def write_manifest(
    root: Path,
    version: str,
    target: str,
    *,
    recursive: bool = True,
    reject_symlinks: bool = True,
) -> dict:
    manifest = create_manifest(root, version, target, recursive=recursive, reject_symlinks=reject_symlinks)
    write_canonical_json(Path(root) / "manifest.json", manifest)
    return manifest


def verify_manifest(
    root: Path,
    version: str | None = None,
    target: str | None = None,
    *,
    recursive: bool = True,
) -> dict:
    root = Path(root)
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    if version is not None and manifest.get("version") != version:
        raise ValueError("portable manifest identity mismatch")
    if target is not None and manifest.get("target") != target:
        raise ValueError("portable manifest identity mismatch")
    recorded = {entry["path"]: entry for entry in manifest.get("files", [])}
    actual = create_manifest(
        root,
        manifest.get("version", ""),
        manifest.get("target", ""),
        recursive=recursive,
    )["files"]
    if [entry["path"] for entry in actual] != list(recorded):
        raise ValueError("portable manifest file list mismatch")
    for entry in actual:
        if entry != recorded[entry["path"]]:
            raise ValueError(f"portable manifest checksum mismatch: {entry['path']}")
    return manifest


def write_scanner_descriptor(
    stage: Path,
    repo: Path,
    *,
    app_id: str,
    version: str,
    target: str,
    executable: str,
    archive_layout: str = "single-top-dir",
    notices: list[str] | None = None,
) -> dict | None:
    descriptor = scanner_descriptor.build_scanner_descriptor_from_repo(
        repo,
        app_id=app_id,
        version=version,
        target=target,
        executable=executable,
        archive_layout=archive_layout,
        notices=notices,
    )
    if descriptor is not None:
        write_canonical_json(Path(stage) / "scanner.json", descriptor)
    return descriptor


def verify_scanner_descriptor_file(
    root: Path,
    *,
    app_id: str,
    target: str,
    version: str | None = None,
    executable: str | None = None,
    required: bool = False,
) -> dict | None:
    descriptor_path = Path(root) / "scanner.json"
    if not descriptor_path.is_file():
        if required:
            raise ValueError(f"{root}: missing embedded scanner.json")
        return None
    descriptor = scanner_descriptor.validate_scanner_descriptor(
        json.loads(descriptor_path.read_text(encoding="utf-8"))
    )
    if descriptor["app"] != app_id or descriptor["target"] != target:
        raise ValueError(f"scanner.json identity mismatch for {app_id} ({target})")
    if version is not None and descriptor["version"] != version:
        raise ValueError(f"scanner.json version mismatch for {app_id}: {descriptor['version']} != {version}")
    if executable is not None and descriptor["executable"] != executable:
        raise ValueError(f"scanner.json executable mismatch for {app_id}: {descriptor['executable']} != {executable}")
    return descriptor


def write_deterministic_tar_gz(
    archive: Path,
    entries: Iterable[tuple[str, Path, int]],
    *,
    tar_format: int = tarfile.GNU_FORMAT,
    compresslevel: int = 9,
) -> Path:
    archive = Path(archive)
    partial = archive.with_name(archive.name + ".partial")
    try:
        with partial.open("wb") as raw:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=compresslevel) as compressed:
                with tarfile.open(fileobj=compressed, mode="w", format=tar_format) as bundle:
                    for arcname, source, mode in entries:
                        source = Path(source)
                        info = tarfile.TarInfo(arcname)
                        info.size = source.stat().st_size
                        info.mode = mode
                        info.mtime = info.uid = info.gid = 0
                        info.uname = info.gname = ""
                        with source.open("rb") as stream:
                            bundle.addfile(info, stream)
        partial.replace(archive)
    finally:
        partial.unlink(missing_ok=True)
    return archive


def write_deterministic_zip(
    archive: Path,
    entries: Iterable[tuple[str, Path, int]],
    *,
    create_system: int = 3,
    compresslevel: int = 9,
) -> Path:
    archive = Path(archive)
    partial = archive.with_name(archive.name + ".partial")
    try:
        with zipfile.ZipFile(partial, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=compresslevel) as bundle:
            for arcname, source, mode in entries:
                source = Path(source)
                info = zipfile.ZipInfo(arcname, date_time=(1980, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = create_system
                info.external_attr = (mode & 0xFFFF) << 16
                force_zip64 = source.stat().st_size >= zipfile.ZIP64_LIMIT
                with source.open("rb") as source_stream, bundle.open(info, "w", force_zip64=force_zip64) as output:
                    shutil.copyfileobj(source_stream, output)
        partial.replace(archive)
    finally:
        partial.unlink(missing_ok=True)
    return archive


def safe_archive_path(name: str) -> PurePosixPath:
    if PureWindowsPath(name).drive:
        raise ValueError(f"unsafe archive path: {name}")
    normalized = name.replace("\\", "/")
    path = PurePosixPath(normalized)
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError(f"unsafe archive path: {name}")
    return path


def safe_extract_archive(archive: Path, destination: Path, *, allow_dirs: bool = True) -> None:
    archive = Path(archive)
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    name = archive.name
    if name.endswith(".zip"):
        with zipfile.ZipFile(archive) as bundle:
            for member in bundle.infolist():
                rel = safe_archive_path(member.filename)
                if member.is_dir():
                    if not allow_dirs:
                        raise ValueError(f"unexpected directory entry in archive: {member.filename}")
                    continue
                target = destination.joinpath(*rel.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(member) as source, target.open("wb") as output:
                    shutil.copyfileobj(source, output)
                mode = (member.external_attr >> 16) & 0o777
                if mode:
                    target.chmod(mode)
    elif name.endswith(".tar.gz") or name.endswith(".tgz"):
        with tarfile.open(archive, "r:gz") as bundle:
            for member in bundle.getmembers():
                rel = safe_archive_path(member.name)
                if member.isdir():
                    if not allow_dirs:
                        raise ValueError(f"portable archive contains a non-file entry: {member.name}")
                    destination.joinpath(*rel.parts).mkdir(parents=True, exist_ok=True)
                    continue
                if not member.isfile():
                    raise ValueError(f"portable archive contains a non-file entry: {member.name}")
                contents = bundle.extractfile(member)
                if contents is None:
                    raise ValueError(f"cannot read archive entry: {member.name}")
                target = destination.joinpath(*rel.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("wb") as output:
                    shutil.copyfileobj(contents, output)
                target.chmod(member.mode)
    elif name.endswith(".pkg"):
        expanded = Path(tempfile.mkdtemp(prefix="neurodesk-pkg-"))
        shutil.rmtree(expanded)
        try:
            subprocess.run(["pkgutil", "--expand-full", str(archive), str(expanded)], check=True)
            for payload in sorted(expanded.glob("*/Payload")):
                shutil.copytree(payload, destination, dirs_exist_ok=True, symlinks=True)
        finally:
            shutil.rmtree(expanded, ignore_errors=True)
    else:
        raise ValueError(f"{name}: unknown archive format")


def check_linux_abi(root: Path, *, max_glibc=None, max_glibcxx=None) -> None:
    kwargs = {}
    if max_glibc is not None:
        kwargs["max_glibc"] = max_glibc
    if max_glibcxx is not None:
        kwargs["max_glibcxx"] = max_glibcxx
    problems = linux_abi.linux_abi_problems(Path(root), **kwargs)
    if problems:
        raise ValueError("portable Linux archive exceeds the glibc/libstdc++ ABI baseline:\n" + "\n".join(problems))
