#!/usr/bin/env python3
"""Build and verify portable QIBA MSK CLI release archives."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

NATIVE_ROOT = Path(__file__).resolve().parent.parent
REPOSITORY_ROOT = NATIVE_ROOT.parent.parent
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts/lib"))
import linux_abi
import windows_signing

DOCUMENTS = ("README.md", "LICENSE", "NOTICE")
PLATFORMS = {
    "linux-x64": {
        "executable": "qiba-msk",
        "extension": ".tar.gz",
    },
    "windows-x64": {
        "executable": "qiba-msk.exe",
        "extension": ".zip",
    },
}
VERSION_PATTERN = re.compile(r"[0-9]+(?:\.[0-9A-Za-z_-]+)+")


def release_version(cargo_toml=NATIVE_ROOT / "Cargo.toml"):
    text = Path(cargo_toml).read_text(encoding="utf-8")
    package = text.split("[package]", 1)[1].split("[", 1)[0]
    match = re.search(r'^version\s*=\s*"([^"]+)"\s*$', package, re.MULTILINE)
    if not match or not VERSION_PATTERN.fullmatch(match.group(1)):
        raise ValueError("Cargo package version is missing or invalid")
    return match.group(1)


def archive_name(platform, version):
    if platform not in PLATFORMS:
        raise ValueError(f"unsupported platform: {platform}")
    if not VERSION_PATTERN.fullmatch(version):
        raise ValueError(f"invalid release version: {version!r}")
    return f"qiba-msk-{version}-{platform}{PLATFORMS[platform]['extension']}"


def _payload(platform, target_dir, documents_dir):
    spec = PLATFORMS[platform]
    files = [
        (spec["executable"], Path(target_dir) / spec["executable"]),
        *((name, Path(documents_dir) / name) for name in DOCUMENTS),
    ]
    missing = [str(path) for _, path in files if not path.is_file()]
    if missing:
        raise FileNotFoundError("missing release payload: " + ", ".join(missing))
    return files


def _tar_archive(path, files, executable):
    partial = path.with_name(path.name + ".partial")
    with partial.open("wb") as raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.GNU_FORMAT) as archive:
                for name, source in files:
                    info = tarfile.TarInfo(name)
                    info.size = source.stat().st_size
                    info.mode = 0o755 if name == executable else 0o644
                    info.mtime = info.uid = info.gid = 0
                    info.uname = info.gname = ""
                    with source.open("rb") as stream:
                        archive.addfile(info, stream)
    partial.replace(path)


def _zip_archive(path, files, executable):
    partial = path.with_name(path.name + ".partial")
    with zipfile.ZipFile(partial, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name, source in files:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            mode = 0o755 if name == executable else 0o644
            info.external_attr = mode << 16
            with source.open("rb") as source_stream, archive.open(info, "w") as output:
                shutil.copyfileobj(source_stream, output)
    partial.replace(path)


def build_archive(platform, version, target_dir, documents_dir, dist_dir):
    spec = PLATFORMS[platform]
    dist_dir = Path(dist_dir)
    dist_dir.mkdir(parents=True, exist_ok=True)
    archive = dist_dir / archive_name(platform, version)
    files = _payload(platform, target_dir, documents_dir)
    with tempfile.TemporaryDirectory(prefix="qiba-msk-stage-") as stage_str:
        stage = Path(stage_str)
        for name, source in files:
            shutil.copy2(source, stage / name)
        if spec["extension"] != ".tar.gz":
            windows_signing.sign_tree(stage, (spec["executable"],))
        manifest_entries = []
        for path in sorted(stage.iterdir()):
            if not path.is_file() or path.name == "manifest.json":
                continue
            raw = path.read_bytes()
            manifest_entries.append({
                "path": path.name,
                "bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
            })
        manifest = {
            "schema": 1,
            "version": version,
            "target": platform,
            "files": manifest_entries,
        }
        (stage / "manifest.json").write_bytes(
            (json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")
        )
        staged = sorted((path.name, path) for path in stage.iterdir())
        if spec["extension"] == ".tar.gz":
            _tar_archive(archive, staged, spec["executable"])
        else:
            _zip_archive(archive, staged, spec["executable"])
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_name(archive.name + ".sha256").write_bytes(
        f"{digest}  {archive.name}\n".encode("utf-8")
    )
    archive.chmod(0o644)
    archive.with_name(archive.name + ".sha256").chmod(0o644)
    return archive


def _extract_archive(archive_path, dest_dir):
    archive_path = Path(archive_path)
    dest_dir = Path(dest_dir)
    if archive_path.name.endswith(".tar.gz"):
        with tarfile.open(archive_path, "r:gz") as tf:
            for member in tf.getmembers():
                if member.name.startswith("/") or ".." in Path(member.name).parts:
                    raise ValueError(f"unsafe tar entry: {member.name}")
            tf.extractall(dest_dir)
    elif archive_path.name.endswith(".zip"):
        with zipfile.ZipFile(archive_path, "r") as zf:
            for info in zf.infolist():
                if info.filename.startswith("/") or ".." in Path(info.filename).parts:
                    raise ValueError(f"unsafe zip entry: {info.filename}")
                zf.extract(info, dest_dir)
    else:
        raise ValueError(f"unsupported archive: {archive_path}")


def verify_archive(platform, version, dist_dir, skip_exec=False):
    spec = PLATFORMS[platform]
    dist_dir = Path(dist_dir)
    archive = dist_dir / archive_name(platform, version)
    sha_file = archive.with_name(archive.name + ".sha256")
    expected_line = sha_file.read_text(encoding="utf-8").strip()
    expected_sha = expected_line.split()[0]
    actual_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
    if actual_sha != expected_sha:
        raise RuntimeError(f"SHA-256 mismatch for {archive.name}: expected {expected_sha}, got {actual_sha}")

    lines = [
        f"archive: {archive.name}",
        f"sha256: {actual_sha}",
        f"platform: {platform}",
        f"version: {version}",
    ]
    with tempfile.TemporaryDirectory(prefix="qiba-msk-verify-") as tmp_str:
        extracted = Path(tmp_str)
        _extract_archive(archive, extracted)
        manifest = json.loads((extracted / "manifest.json").read_text(encoding="utf-8"))
        listed = {}
        for entry in manifest.get("files", []):
            rel = entry["path"]
            target = extracted / rel
            if not target.is_file():
                raise RuntimeError(f"missing manifest file: {rel}")
            raw = target.read_bytes()
            if len(raw) != entry["bytes"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
                raise RuntimeError(f"manifest digest mismatch for {rel}")
            listed[rel] = entry["sha256"]
        actual_files = {p.name for p in extracted.iterdir() if p.is_file() and p.name != "manifest.json"}
        if actual_files != set(listed):
            raise RuntimeError(f"unlisted files in archive: {sorted(actual_files ^ set(listed))}")
        lines.append(f"manifest_files: {len(listed)}")

        exe = extracted / spec["executable"]
        if platform == "linux-x64":
            abi = linux_abi.check_tree_abi(
                extracted,
                max_glibc=linux_abi.NODE_CLI_MAX_GLIBC,
                max_glibcxx=linux_abi.NODE_CLI_MAX_GLIBCXX,
            )
            lines.append(
                "linux_abi: PASS "
                f"(max GLIBC={abi.get('max_glibc') or 'none'}, "
                f"max GLIBCXX={abi.get('max_glibcxx') or 'none'})"
            )
        if not skip_exec:
            exe.chmod(0o755)
            out = subprocess.run(
                [str(exe), "--help"],
                check=True,
                capture_output=True,
                text=True,
                timeout=30,
            )
            if "qiba-msk" not in out.stdout.lower() and "cartilage" not in out.stdout.lower():
                raise RuntimeError(f"unexpected --help output: {out.stdout[:200]}")
            lines.append("self_check: PASS (--help)")

    validation = archive.with_name(archive.name + ".validation.txt")
    validation.write_bytes(("\n".join(lines) + "\n").encode("utf-8"))
    validation.chmod(0o644)
    return validation


def main(argv=None):
    parser = argparse.ArgumentParser(description="Build and verify portable QIBA MSK CLI archives.")
    parser.add_argument("command", choices=("package", "verify"))
    parser.add_argument("platform", choices=sorted(PLATFORMS))
    parser.add_argument("--target-dir", default=str(NATIVE_ROOT / "target/release"))
    parser.add_argument("--dist-dir", default=str(NATIVE_ROOT / "dist"))
    args = parser.parse_args(argv)
    version = release_version()
    if args.command == "package":
        archive = build_archive(args.platform, version, args.target_dir, NATIVE_ROOT, args.dist_dir)
        print(f"Packaged {archive}")
    else:
        validation = verify_archive(args.platform, version, args.dist_dir)
        print(f"Verified {validation}")


if __name__ == "__main__":
    main()
