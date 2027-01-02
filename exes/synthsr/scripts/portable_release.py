#!/usr/bin/env python3
"""Build and verify portable SynthSR release archives."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

NATIVE_ROOT = Path(__file__).resolve().parent.parent
REPOSITORY_ROOT = NATIVE_ROOT.parent.parent
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts/lib"))
import linux_abi
import native_package
import windows_signing

DOCUMENTS = ("README.md", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md")
PLATFORMS = {
    "linux-x64": {
        "executable": "synthsr",
        "library": "libwebgpu_dawn.so",
        "extension": ".tar.gz",
        "host": "linux",
        "target": "x86_64-linux",
    },
    "windows-x64": {
        "executable": "synthsr.exe",
        "library": "webgpu_dawn.dll",
        "extension": ".zip",
        "host": "win32",
        "target": "x86_64-windows",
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
    return f"synthsr-{version}-{platform}{PLATFORMS[platform]['extension']}"


def _payload(platform, target_dir, documents_dir):
    spec = PLATFORMS[platform]
    files = [
        (spec["executable"], Path(target_dir) / spec["executable"]),
        (spec["library"], Path(target_dir) / spec["library"]),
        *((name, Path(documents_dir) / name) for name in DOCUMENTS),
    ]
    missing = [str(path) for _, path in files if not path.is_file()]
    if missing:
        raise FileNotFoundError("missing release payload: " + ", ".join(missing))
    return files


@contextmanager
def package_directory():
    with native_package.retrying_tempdir("synthsr package ", sleep=time.sleep) as directory:
        yield directory


def build_archive(platform, version, target_dir, documents_dir, dist_dir):
    spec = PLATFORMS[platform]
    dist_dir = Path(dist_dir)
    dist_dir.mkdir(parents=True, exist_ok=True)
    archive = dist_dir / archive_name(platform, version)
    files = _payload(platform, target_dir, documents_dir)
    with package_directory() as stage:
        for name, source in files:
            shutil.copy2(source, stage / name)
        native_package.write_scanner_descriptor(
            stage,
            REPOSITORY_ROOT,
            app_id="synthsr",
            version=version,
            target=platform,
            executable=spec["executable"],
            archive_layout="flat",
            notices=["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"],
        )
        if spec["extension"] != ".tar.gz":
            windows_signing.sign_tree(stage, (spec["executable"], spec["library"]))
        native_package.write_manifest(stage, version, platform, recursive=False)
        staged = [
            (
                path.name,
                path,
                0o755 if path.name in (spec["executable"], "libwebgpu_dawn.so") else 0o644,
            )
            for path in sorted(stage.iterdir())
        ]
        if spec["extension"] == ".tar.gz":
            native_package.write_deterministic_tar_gz(archive, staged)
        else:
            native_package.write_deterministic_zip(archive, staged)
    native_package.write_sha256_file(archive, chmod_mode=0o644)
    return archive


def _extract_checked(platform, archive, destination):
    spec = PLATFORMS[platform]
    expected = {spec["executable"], spec["library"], *DOCUMENTS}
    optional = {"scanner.json", "manifest.json"}
    native_package.safe_extract_archive(archive, destination, allow_dirs=False)
    names = {
        path.relative_to(destination).as_posix()
        for path in destination.rglob("*")
        if path.is_file()
    }
    if platform == "windows-x64" and windows_signing.EVIDENCE in names:
        expected.add(windows_signing.EVIDENCE)
    if not expected.issubset(names) or not names.issubset(expected | optional):
        raise ValueError(f"unexpected archive contents: {sorted(names)}")
    native_package.verify_scanner_descriptor_file(
        destination,
        app_id="synthsr",
        target=platform,
        executable=spec["executable"],
    )


def verify_archive(platform, archive, fixture=REPOSITORY_ROOT / "apps/synthsr/test/fixtures/validation.nii.gz"):
    spec = PLATFORMS[platform]
    archive = Path(archive)
    actual_digest = native_package.verify_sha256_file(archive, check_name=True)
    if sys.platform != spec["host"]:
        raise RuntimeError(f"verify {platform} on its native runner")

    with package_directory() as extracted:
        _extract_checked(platform, archive, extracted)
        if platform == "windows-x64":
            windows_signing.verify_tree(extracted, (spec["executable"], spec["library"]), native=True)
        if platform == "linux-x64":
            native_package.check_linux_abi(
                extracted,
                max_glibc=linux_abi.MR31_MAX_GLIBC,
                max_glibcxx=linux_abi.MR31_MAX_GLIBCXX,
            )
        executable = extracted / spec["executable"]
        executable.chmod(0o755)
        environment = os.environ.copy()
        environment.pop("LD_LIBRARY_PATH", None)
        self_check = subprocess.run(
            [str(executable), "--self-check"], capture_output=True, text=True, check=True,
            cwd=extracted, env=environment,
        )
        version = release_version()
        for value in [f"synthsr {version}", f"target: {spec['target']}", "cpu: ok"]:
            if value not in self_check.stdout:
                raise ValueError(f"self-check did not report {value!r}")

        output = extracted / "validation-output.nii.gz"
        inference = subprocess.run(
            [str(executable), str(fixture), str(output), "--threads", "2", "--quiet"],
            capture_output=True,
            text=True,
            check=True,
            cwd=extracted,
            env=environment,
        )
        report = json.loads((extracted / "validation-output.json").read_text(encoding="utf-8"))
        if not output.is_file() or report.get("executionProvider") != "cpu" or report.get("threads") != 2:
            raise ValueError("packaged CPU inference did not produce the expected output and report")

    validation = archive.with_name(archive.name + ".validation.txt")
    validation.write_text(
        f"archive: {archive.name}\nsha256: {actual_digest}\n"
        f"extracted package: ok\npackaged CPU inference: ok\n\n{self_check.stdout}{inference.stdout}",
        encoding="utf-8",
    )
    validation.chmod(0o644)
    return validation


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("package", "verify"))
    parser.add_argument("platform", choices=tuple(PLATFORMS))
    args = parser.parse_args()
    version = release_version()
    archive = NATIVE_ROOT / "dist" / archive_name(args.platform, version)
    if args.action == "package":
        archive = build_archive(
            args.platform, version, NATIVE_ROOT / "target/release", NATIVE_ROOT, NATIVE_ROOT / "dist"
        )
        print(archive)
    else:
        print(verify_archive(args.platform, archive))


if __name__ == "__main__":
    main()
