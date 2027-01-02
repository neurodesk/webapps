#!/usr/bin/env python3
"""Build and verify portable QIBA MSK CLI release archives."""

import argparse
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

NATIVE_ROOT = Path(__file__).resolve().parent.parent
REPOSITORY_ROOT = NATIVE_ROOT.parent.parent
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts/lib"))
import linux_abi
import native_package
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
VERSION_PATTERN = native_package.VERSION_PATTERN


def release_version(cargo_toml=NATIVE_ROOT / "Cargo.toml"):
    return native_package.read_cargo_version(cargo_toml)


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
        native_package.write_manifest(stage, version, platform, recursive=False)
        staged = [
            (path.name, path, 0o755 if path.name == spec["executable"] else 0o644)
            for path in sorted(stage.iterdir())
        ]
        if spec["extension"] == ".tar.gz":
            native_package.write_deterministic_tar_gz(archive, staged)
        else:
            native_package.write_deterministic_zip(archive, staged)
    native_package.write_sha256_file(archive, chmod_mode=0o644)
    return archive


def verify_archive(platform, version, dist_dir, skip_exec=False):
    spec = PLATFORMS[platform]
    dist_dir = Path(dist_dir)
    archive = dist_dir / archive_name(platform, version)
    actual_sha = native_package.verify_sha256_file(archive, check_name=False)

    lines = [
        f"archive: {archive.name}",
        f"sha256: {actual_sha}",
        f"platform: {platform}",
        f"version: {version}",
    ]
    with tempfile.TemporaryDirectory(prefix="qiba-msk-verify-") as tmp_str:
        extracted = Path(tmp_str)
        native_package.safe_extract_archive(archive, extracted)
        manifest = native_package.verify_manifest(extracted, version, platform, recursive=False)
        lines.append(f"manifest_files: {len(manifest['files'])}")

        exe = extracted / spec["executable"]
        if platform == "linux-x64":
            native_package.check_linux_abi(
                extracted,
                max_glibc=linux_abi.NODE_CLI_MAX_GLIBC,
                max_glibcxx=linux_abi.NODE_CLI_MAX_GLIBCXX,
            )
            lines.append("linux_abi: PASS")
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
