#!/usr/bin/env python3
"""Build and verify portable archives of a Node command-line package.

The package directory supplies package.json (name, version, the single bin
entry and dependencies) and release.json (display name, linked app, run
arguments, README text, validation script and release targets).
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import pathlib
import platform
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
import zlib
from dataclasses import dataclass


ROOT = pathlib.Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import linux_abi
import scanner_descriptor
import windows_signing

HERE = ROOT / "exes/node-cli"
DIST = HERE / "dist"
NODE_PLATFORMS = {"linux": "linux", "windows": "win32", "macos": "darwin"}
NODE_ENTITLEMENTS = HERE / "entitlements/node.plist"
# Notarization rejects an executable that allows debuggers to attach.
NOT_NOTARIZABLE = frozenset({"com.apple.security.get-task-allow"})
LC_CODE_SIGNATURE = 0x1D
CSMAGIC_EMBEDDED_SIGNATURE = 0xFADE0CC0
CSMAGIC_EMBEDDED_ENTITLEMENTS = 0xFADE7171
THIN_MACHO_MAGICS = (b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xfe\xed\xfa\xce")
UNIVERSAL_MACHO_MAGICS = (b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf")


@dataclass(frozen=True)
class ReleaseTarget:
    id: str
    app: str
    tool: str
    package: str
    package_dir: pathlib.Path
    display_name: str
    version: str
    archive_name: str
    directory: str
    executable: str
    archive_kind: str
    run: str
    readme_run: str
    readme_notes: tuple[str, ...]
    validation: pathlib.Path
    onnx_runtime: str | None
    build: bool
    bundle_models: bool
    native_executables: tuple[str, ...]
    node_version: str
    node_url: str
    node_sha256: str
    node_executable: str
    node_platform: str
    node_arch: str

    @property
    def windows(self) -> bool:
        return self.node_platform == "win32"

    @property
    def private_node(self) -> str:
        return "runtime/node.exe" if self.windows else "runtime/node"

    @property
    def installer(self) -> bool:
        return self.archive_kind == "pkg"

    @property
    def executables(self) -> tuple[str, ...]:
        """Files installed executable: the launcher, the private runtime and any native tools."""
        return (self.executable, self.private_node, *self.native_executables)

    @property
    def install_directory(self) -> pathlib.PurePosixPath:
        return pathlib.PurePosixPath("/usr/local/lib/neurodesk", self.tool)

    @property
    def command_link(self) -> pathlib.PurePosixPath:
        return pathlib.PurePosixPath("/usr/local/bin", self.tool)

    @property
    def package_identifier(self) -> str:
        return f"org.neurodesk.{self.tool}"


@dataclass(frozen=True)
class SigningStep:
    path: pathlib.Path
    entitlements: pathlib.Path | None


@dataclass(frozen=True)
class MacSigning:
    """Developer ID identities for a release, or ad hoc signing ("-") and no installer identity."""

    application: str
    installer: str | None

    @property
    def adhoc(self) -> bool:
        return self.installer is None


def mac_signing(environment) -> MacSigning:
    application = environment.get("MACOS_SIGN_IDENTITY") or "-"
    installer = environment.get("MACOS_INSTALLER_IDENTITY") or None
    if (application == "-") != (installer is None):
        raise ValueError("a signed installer needs both MACOS_SIGN_IDENTITY and MACOS_INSTALLER_IDENTITY")
    return MacSigning(application, installer)


def artifact_name(target: ReleaseTarget, signing: MacSigning | None) -> str:
    """Ad hoc installers get their own name so a test build can never be published as a release."""
    if target.installer and signing.adhoc:
        return target.archive_name.removesuffix(".pkg") + "-adhoc.pkg"
    return target.archive_name


def _read_json(path: pathlib.Path) -> dict:
    return json.loads(path.read_text(encoding="utf8"))


def load_target(repo: pathlib.Path, package_dir: str, target_id: str) -> ReleaseTarget:
    directory = (repo / package_dir).resolve()
    package = _read_json(directory / "package.json")
    release = _read_json(directory / "release.json")
    app = _read_json(repo / "apps" / release["app"] / "package.json")
    runtimes = _read_json(HERE / "node-runtimes.json")
    if package["version"] != app["version"]:
        raise ValueError(f"{package['name']} and app {release['app']} versions differ")
    if len(package.get("bin", {})) != 1:
        raise ValueError(f"{package['name']} must declare exactly one bin entry")
    [(tool, entry)] = package["bin"].items()
    if pathlib.PurePosixPath(entry) != pathlib.PurePosixPath("bin", f"{tool}.js"):
        raise ValueError(f"{package['name']} bin must be bin/{tool}.js for the launcher")
    if target_id not in release["targets"] or target_id not in runtimes["targets"]:
        raise ValueError(f"unknown {tool} release target: {target_id}")
    definition = release["targets"][target_id]
    runtime = runtimes["targets"][target_id]
    if pathlib.PurePath(definition["executable"]).stem != tool:
        raise ValueError(f"{target_id} executable must be named after {tool}")
    system, architecture = target_id.split("-", 1)
    version = package["version"]
    archive_kind = definition["archive"]
    if (archive_kind == "pkg") != (system == "macos"):
        raise ValueError(f"{target_id} must ship as {'a .pkg installer' if system == 'macos' else 'an archive'}")
    archive_name = f"{tool}-{version}-{target_id}.{archive_kind}"
    native = tuple(definition.get("native", ()))
    for path in native:
        parts = pathlib.PurePosixPath(path).parts
        if parts[:1] != ("app",) or ".." in parts or pathlib.PurePosixPath(path).is_absolute():
            raise ValueError(f"{target_id} native executable must be inside app/: {path}")
    if not all(character.isalnum() or character in ".-_" for character in archive_name):
        raise ValueError("release target produced an unsafe archive name")
    return ReleaseTarget(
        id=target_id,
        app=release["app"],
        tool=tool,
        package=package["name"],
        package_dir=directory,
        display_name=release["displayName"],
        version=version,
        archive_name=archive_name,
        directory=f"{tool}-{version}-{target_id}",
        executable=definition["executable"],
        archive_kind=archive_kind,
        run=release["run"],
        readme_run=release["readme"]["run"],
        readme_notes=tuple(release["readme"]["notes"]),
        validation=directory / release["validation"],
        onnx_runtime=package.get("dependencies", {}).get("onnxruntime-node"),
        build="build" in package.get("scripts", {}),
        bundle_models=release.get("bundleModels", True),
        native_executables=native,
        node_version=runtimes["version"],
        node_url=runtime["url"],
        node_sha256=runtime["sha256"],
        node_executable=runtime["executable"],
        node_platform=NODE_PLATFORMS[system],
        node_arch=architecture,
    )


def _sha256(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def create_manifest(root: pathlib.Path, version: str, target: str) -> dict:
    files = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"portable archives cannot contain a symlink: {path}")
        if path.is_file():
            relative = path.relative_to(root).as_posix()
            if relative == "manifest.json":
                continue
            if relative.startswith("../") or relative.startswith("/"):
                raise ValueError(f"archive path escapes its root: {relative}")
            files.append({"path": relative, "bytes": path.stat().st_size, "sha256": _sha256(path)})
    return {"schema": 1, "version": version, "target": target, "files": files}


def _run(command: list[str], *, cwd: pathlib.Path = ROOT, env: dict | None = None) -> subprocess.CompletedProcess:
    path = (env or os.environ).get("PATH")
    executable = shutil.which(command[0], path=path)
    if executable is None:
        raise FileNotFoundError(f"required executable is not on PATH: {command[0]}")
    resolved = [executable, *command[1:]]
    try:
        return subprocess.run(resolved, cwd=cwd, env=env, check=True, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except subprocess.CalledProcessError as error:
        # The output is captured for receipts; a failure must still show it in the CI log.
        sys.stderr.write(error.output or "")
        raise


def _host() -> str:
    system = {"win32": "windows", "darwin": "macos"}.get(sys.platform, "linux" if sys.platform.startswith("linux") else sys.platform)
    machine = platform.machine().lower()
    architecture = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}.get(machine, machine)
    return f"{system}-{architecture}"


def _assert_native_host(target: ReleaseTarget) -> None:
    host = _host()
    if host != target.id:
        raise ValueError(f"{target.id} must be packaged on a matching host, not {host}")


def _download_runtime(target: ReleaseTarget, destination: pathlib.Path) -> pathlib.Path:
    archive = destination / pathlib.PurePosixPath(target.node_url).name
    with urllib.request.urlopen(target.node_url) as response, archive.open("wb") as output:
        shutil.copyfileobj(response, output)
    actual = _sha256(archive)
    if actual != target.node_sha256:
        raise ValueError(f"Node {target.node_version} checksum mismatch: {actual}")
    return archive


def _archive_member(names: list[str], suffix: str) -> str:
    matches = [name for name in names if name == suffix or name.endswith("/" + suffix)]
    if matches:
        depth = min(name.count("/") for name in matches)
        matches = [name for name in matches if name.count("/") == depth]
    if len(matches) != 1:
        raise ValueError(f"Node archive must contain one top-level {suffix}; found {len(matches)}")
    return matches[0]


def _extract_node_files(archive: pathlib.Path, target: ReleaseTarget, destination: pathlib.Path) -> None:
    node = destination / target.private_node
    licenses = destination / "licenses/node"
    node.parent.mkdir(parents=True)
    licenses.mkdir(parents=True)
    if archive.suffix == ".zip":
        with zipfile.ZipFile(archive) as source:
            executable = _archive_member(source.namelist(), target.node_executable)
            license_name = _archive_member(source.namelist(), "LICENSE")
            node.write_bytes(source.read(executable))
            (licenses / "LICENSE").write_bytes(source.read(license_name))
    else:
        with tarfile.open(archive, "r:*") as source:
            names = source.getnames()
            executable = source.extractfile(_archive_member(names, target.node_executable))
            license_file = source.extractfile(_archive_member(names, "LICENSE"))
            if executable is None or license_file is None:
                raise ValueError("Node archive entries are not regular files")
            node.write_bytes(executable.read())
            (licenses / "LICENSE").write_bytes(license_file.read())
    if not target.windows:
        node.chmod(0o755)


def _deploy_application(stage: pathlib.Path, target: ReleaseTarget) -> None:
    environment = os.environ.copy()
    environment["ONNXRUNTIME_NODE_INSTALL"] = "skip"
    environment["CI"] = "true"
    if target.build:
        _run(["pnpm", "--filter", target.package, "run", "build"], env=environment)
    _run(
        ["pnpm", "--filter", target.package, "deploy", str(stage / "app"), "--prod", "--legacy"],
        env=environment,
    )


def _package_entries(container: pathlib.Path):
    if not container.is_dir():
        return
    for entry in sorted(container.iterdir()):
        if entry.name.startswith("."):
            continue
        if entry.name.startswith("@") and entry.is_dir():
            for package in sorted(entry.iterdir()):
                yield pathlib.PurePosixPath(entry.name, package.name), package
        else:
            yield pathlib.PurePosixPath(entry.name), entry


def _flatten_node_modules(app: pathlib.Path, package_name: str) -> None:
    source_root = app / "node_modules"
    flat_root = app / "node_modules.flat"
    packages = {}
    for container in (source_root / ".pnpm/node_modules", source_root):
        for relative, source in _package_entries(container):
            resolved = source.resolve()
            if resolved == app.resolve():
                continue
            package_json = resolved / "package.json"
            if package_json.is_file() and _read_json(package_json).get("name") == package_name:
                continue
            packages[relative] = resolved
    for relative, source in packages.items():
        destination = flat_root.joinpath(*relative.parts)
        destination.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, destination, symlinks=False)
        else:
            shutil.copy2(source, destination)
    flat_root.mkdir(exist_ok=True)
    shutil.rmtree(source_root)
    flat_root.rename(source_root)
    for command_directory in sorted(source_root.rglob(".bin"), reverse=True):
        if command_directory.is_dir():
            shutil.rmtree(command_directory)


def _prune_onnx_runtime(app: pathlib.Path, target: ReleaseTarget) -> None:
    runtime_root = app / "node_modules/onnxruntime-node/bin/napi-v6"
    keep = runtime_root / target.node_platform / target.node_arch
    if not (keep / "onnxruntime_binding.node").is_file():
        raise ValueError(f"ONNX Runtime target binding is missing: {keep}")
    for platform_directory in runtime_root.iterdir():
        if platform_directory.name != target.node_platform:
            shutil.rmtree(platform_directory)
    for architecture in (runtime_root / target.node_platform).iterdir():
        if architecture.name != target.node_arch:
            shutil.rmtree(architecture)
    if target.node_platform == "linux":
        for name in ("libonnxruntime_providers_cuda.so", "libonnxruntime_providers_tensorrt.so"):
            path = keep / name
            if path.exists():
                path.unlink()
    foreign = [path for path in runtime_root.rglob("onnxruntime_binding.node") if path.parent != keep]
    if foreign:
        raise ValueError(f"foreign ONNX Runtime bindings remain: {foreign}")


# The Microsoft Visual C++ v14 runtime. Windows does not ship it, and an older copy installed
# by other software is not enough: ONNX Runtime 1.29 fails to initialise against msvcp140.dll
# older than 14.40 ("A dynamic link library (DLL) initialization routine failed"). Releases
# therefore carry it next to every binary that imports it, where the loader looks first.
VC_RUNTIME_DLLS = frozenset({
    "concrt140.dll",
    "msvcp140.dll",
    "msvcp140_1.dll",
    "msvcp140_2.dll",
    "msvcp140_atomic_wait.dll",
    "msvcp140_codecvt_ids.dll",
    "vccorlib140.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
    "vcruntime140_threads.dll",
})
MINIMUM_VC_RUNTIME = (14, 40)
VC_RUNTIME_NOTICE = """The msvcp140*.dll, vcruntime140*.dll, concrt140.dll and vccorlib140.dll files next to native
modules in this release are the Microsoft Visual C++ v14 runtime
(Visual Studio 2022 or 2026 redistributable), distributed
app-locally under the Visual Studio redistribution terms
(https://learn.microsoft.com/visualstudio/releases/2022/redistribution and
https://learn.microsoft.com/visualstudio/releases/2026/redistribution).
Copyright Microsoft Corporation. All rights reserved.
These proprietary Microsoft binaries retain their original signatures and
are not covered by the application's open-source license. Their use and
redistribution are subject to Microsoft's terms, available at:
https://visualstudio.microsoft.com/license-terms/vs2022-ga-proenterprise/
https://visualstudio.microsoft.com/license-terms/vs2026-ga-pro-enterprise/
They let the release run on Windows without installing the Visual C++
Redistributable and regardless of an older copy installed by other software.
"""
PE_SUFFIXES = (".exe", ".dll", ".node")


def _pe_sections(data: bytes) -> tuple[int, list[tuple[int, int, int, int]]] | None:
    """The optional header offset and (address, virtual size, raw size, raw offset) per section."""
    if data[:2] != b"MZ" or len(data) < 0x40:
        return None
    offset = struct.unpack_from("<I", data, 0x3C)[0]
    if data[offset:offset + 4] != b"PE\0\0":
        return None
    count, _, _, _, optional_size = struct.unpack_from("<HIIIH", data, offset + 6)
    optional = offset + 24
    sections = []
    for index in range(count):
        header = optional + optional_size + 40 * index
        virtual_size, address, raw_size, raw_offset = struct.unpack_from("<IIII", data, header + 8)
        sections.append((address, virtual_size, raw_size, raw_offset))
    return optional, sections


def _rva_offset(sections: list[tuple[int, int, int, int]], rva: int) -> int:
    for address, virtual_size, raw_size, raw_offset in sections:
        if address <= rva < address + max(virtual_size, raw_size):
            return raw_offset + rva - address
    raise ValueError(f"PE address {rva:#x} is outside every section")


def _c_string(data: bytes, offset: int) -> str:
    return data[offset:data.index(b"\0", offset)].decode("ascii")


def pe_imports(data: bytes) -> frozenset[str]:
    """Lower-case names of the DLLs a PE file imports at load time (not delay-loaded)."""
    parsed = _pe_sections(data)
    if parsed is None:
        raise ValueError("not a PE file")
    optional, sections = parsed
    magic = struct.unpack_from("<H", data, optional)[0]
    directories = optional + {0x10B: 96, 0x20B: 112}[magic]
    import_rva, import_size = struct.unpack_from("<II", data, directories + 8)
    if not import_rva or not import_size:
        return frozenset()
    names = set()
    descriptor = _rva_offset(sections, import_rva)
    while True:
        fields = struct.unpack_from("<IIIII", data, descriptor)
        if not any(fields):
            return frozenset(names)
        names.add(_c_string(data, _rva_offset(sections, fields[3])).lower())
        descriptor += 20


def pe_file_version(data: bytes) -> tuple[int, int, int, int] | None:
    """The file version from a PE file's VS_FIXEDFILEINFO, or None without a version resource."""
    index = data.find(b"\xbd\x04\xef\xfe")
    if index < 0:
        return None
    most, least = struct.unpack_from("<II", data, index + 8)
    return most >> 16, most & 0xFFFF, least >> 16, least & 0xFFFF


def _pe_files(root: pathlib.Path) -> list[pathlib.Path]:
    files = []
    for path in sorted(root.rglob("*")):
        if path.is_file() and path.suffix.lower() in PE_SUFFIXES:
            with path.open("rb") as source:
                if source.read(2) == b"MZ":
                    files.append(path)
    return files


def vc_runtime_problems(root: pathlib.Path) -> list[str]:
    """Binaries importing a Visual C++ runtime DLL that is not beside them or is too old."""
    problems = []
    for path in _pe_files(root):
        present = {entry.name.lower(): entry for entry in path.parent.iterdir() if entry.is_file()}
        relative = path.relative_to(root).as_posix()
        for name in sorted(pe_imports(path.read_bytes()) & VC_RUNTIME_DLLS):
            dependency = present.get(name)
            if dependency is None:
                problems.append(f"{relative} imports {name}, which is not beside it")
                continue
            version = pe_file_version(dependency.read_bytes())
            if version is None or version[:2] < MINIMUM_VC_RUNTIME:
                shown = ".".join(map(str, version)) if version else "unknown"
                problems.append(f"{relative} uses {name} {shown}, older than {'.'.join(map(str, MINIMUM_VC_RUNTIME))}")
    return problems


def find_vc_runtime(environment=None) -> pathlib.Path:
    """The newest x64 release CRT from VS 2022 or 2026, or a licensed VC_RUNTIME_DIR override."""
    environment = os.environ if environment is None else environment
    if environment.get("VC_RUNTIME_DIR"):
        return pathlib.Path(environment["VC_RUNTIME_DIR"])
    vswhere = pathlib.Path(environment.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), "Microsoft Visual Studio/Installer/vswhere.exe")
    if not vswhere.is_file():
        raise FileNotFoundError(f"vswhere.exe not found at {vswhere}; set VC_RUNTIME_DIR to an x64 release CRT folder")
    component = "Microsoft.VisualStudio.Component.VC.Redist.14.Latest"
    command = [str(vswhere), "-version", "[17.0,19.0)", "-products", "*", "-requires", component, "-property", "installationPath", "-utf8"]
    output = subprocess.run(command, check=True, encoding="utf-8-sig", stdout=subprocess.PIPE).stdout
    installations = [pathlib.Path(line.strip()) for line in output.lstrip("\ufeff").splitlines() if line.strip()]
    if not installations:
        raise FileNotFoundError(
            f"no Visual Studio 2022 or 2026 release installation with {component}; "
            f"query {subprocess.list2cmdline(command)} returned no installationPath; "
            "no CRT directories searched; install the C++ redistributable component or set VC_RUNTIME_DIR"
        )
    folders, searched = [], []
    for installation in installations:
        redist = installation / "VC/Redist/MSVC"
        for crt in ("Microsoft.VC143.CRT", "Microsoft.VC145.CRT"):
            pattern = f"*/x64/{crt}"
            searched.append(str(redist / pattern))
            folders.extend(
                folder for folder in redist.glob(pattern)
                if re.fullmatch(r"\d+(?:\.\d+)+", folder.parent.parent.name) and (folder / "msvcp140.dll").is_file()
            )
    if not folders:
        raise FileNotFoundError(
            f"no x64 release CRT containing msvcp140.dll; searched: {', '.join(searched)}; set VC_RUNTIME_DIR"
        )
    return max(folders, key=lambda folder: pe_file_version((folder / "msvcp140.dll").read_bytes()) or (0, 0, 0, 0))


def deploy_vc_runtime(root: pathlib.Path, runtime: pathlib.Path | None = None) -> list[str]:
    """Copy the Visual C++ runtime DLLs each binary imports, and theirs, into that binary's folder."""
    copied = []
    while True:
        needed = set()
        for path in _pe_files(root):
            present = {entry.name.lower() for entry in path.parent.iterdir() if entry.is_file()}
            needed.update((path.parent, name) for name in pe_imports(path.read_bytes()) & VC_RUNTIME_DLLS - present)
        if not needed:
            return copied
        runtime = runtime or find_vc_runtime()
        for directory, name in sorted(needed):
            source = runtime / name
            if not source.is_file():
                raise FileNotFoundError(f"{name} is missing from the Visual C++ runtime {runtime}")
            shutil.copy2(source, directory / name)
            copied.append((directory / name).relative_to(root).as_posix())


def _deploy_vc_runtime(stage: pathlib.Path) -> None:
    if deploy_vc_runtime(stage):
        (stage / "licenses/microsoft-visual-cpp-runtime").mkdir(parents=True, exist_ok=True)
        (stage / "licenses/microsoft-visual-cpp-runtime/README.txt").write_text(VC_RUNTIME_NOTICE, encoding="utf8")
    problems = vc_runtime_problems(stage)
    if problems:
        raise ValueError("Visual C++ runtime deployment is incomplete:\n" + "\n".join(problems))


def _copy_dependency_licenses(app: pathlib.Path, destination: pathlib.Path) -> None:
    notices = []
    for package_json in sorted((app / "node_modules").rglob("package.json")):
        if ".bin" in package_json.parts:
            continue
        package_root = package_json.parent
        metadata = _read_json(package_json)
        name = metadata.get("name", package_root.name)
        version = metadata.get("version", "unknown")
        license_name = metadata.get("license", "see package metadata")
        notices.append(f"{name} {version}: {license_name}")
        relative = package_root.relative_to(app / "node_modules")
        safe = "__".join(relative.parts)
        files = [path for path in package_root.iterdir() if path.is_file() and path.name.upper().startswith(("LICENSE", "LICENCE", "NOTICE"))]
        for source in files:
            target = destination / safe / source.name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    destination.mkdir(parents=True, exist_ok=True)
    (destination / "THIRD_PARTY.txt").write_text("\n".join(notices) + "\n", encoding="utf8")


def _build_launcher(destination: pathlib.Path, target: ReleaseTarget) -> None:
    environment = {**os.environ, "NEURODESK_BUNDLE_MODELS": str(target.bundle_models).lower()}
    _run(["cargo", "build", "--release", "--locked"], cwd=HERE, env=environment)
    suffix = ".exe" if target.windows else ""
    source = HERE / f"target/release/node-cli-launcher{suffix}"
    shutil.copy2(source, destination / target.executable)
    if not suffix:
        (destination / target.executable).chmod(0o755)


def is_macho(path: pathlib.Path) -> bool:
    with path.open("rb") as source:
        header = source.read(8)
    if header[:4] in THIN_MACHO_MAGICS:
        return True
    # Java class files share the universal-binary magic; their second word is a class version of 45 or more.
    return header[:4] in UNIVERSAL_MACHO_MAGICS and 0 < int.from_bytes(header[4:8], "big") < 45


def macho_entitlements(data: bytes) -> bytes | None:
    """Return the entitlements plist embedded in a thin 64-bit Mach-O's code signature."""
    if data[:4] != THIN_MACHO_MAGICS[0]:
        raise ValueError("expected a thin 64-bit little-endian Mach-O")
    (commands,) = struct.unpack_from("<I", data, 16)
    offset = 32
    for _ in range(commands):
        command, size = struct.unpack_from("<2I", data, offset)
        if command == LC_CODE_SIGNATURE:
            start, length = struct.unpack_from("<2I", data, offset + 8)
            signature = data[start : start + length]
            magic, _, blobs = struct.unpack_from(">3I", signature)
            if magic != CSMAGIC_EMBEDDED_SIGNATURE:
                raise ValueError("Mach-O code signature is not an embedded signature")
            for index in range(blobs):
                _, blob = struct.unpack_from(">2I", signature, 12 + 8 * index)
                magic, blob_length = struct.unpack_from(">2I", signature, blob)
                if magic == CSMAGIC_EMBEDDED_ENTITLEMENTS:
                    return signature[blob + 8 : blob + blob_length]
            return None
        offset += size
    return None


def check_node_entitlements(node: pathlib.Path) -> None:
    """The committed entitlements are the official Node binary's, minus those notarization rejects."""
    embedded = macho_entitlements(node.read_bytes())
    if embedded is None:
        raise ValueError(f"the official Node binary carries no entitlements: {node}")
    official = {key: value for key, value in plistlib.loads(embedded).items() if key not in NOT_NOTARIZABLE}
    committed = plistlib.loads(NODE_ENTITLEMENTS.read_bytes())
    if committed != official:
        raise ValueError(f"{NODE_ENTITLEMENTS} differs from the pinned Node binary's entitlements: {sorted(official)}")


def signing_plan(root: pathlib.Path, target: ReleaseTarget) -> list[SigningStep]:
    """Every Mach-O, inside out: libraries and addons, then the Node runtime, then the launcher."""
    node = root / target.private_node
    launcher = root / target.executable
    binaries = [path for path in root.rglob("*") if path.is_file() and not path.is_symlink() and is_macho(path)]
    for required in (node, launcher):
        if required not in binaries:
            raise ValueError(f"expected a Mach-O executable: {required}")
    nested = sorted(
        (path for path in binaries if path not in (node, launcher)),
        key=lambda path: (-len(path.relative_to(root).parts), path.relative_to(root).as_posix()),
    )
    return [*(SigningStep(path, None) for path in nested), SigningStep(node, NODE_ENTITLEMENTS), SigningStep(launcher, None)]


def codesign_command(step: SigningStep, signing: MacSigning) -> list[str]:
    # Ad hoc builds use the hardened runtime too, so every pull request runs what notarization requires.
    timestamp = "--timestamp=none" if signing.adhoc else "--timestamp"
    entitlements = ["--entitlements", str(step.entitlements)] if step.entitlements else []
    return ["codesign", "--force", "--options", "runtime", timestamp, *entitlements, "--sign", signing.application, str(step.path)]


def _sign_macos(stage: pathlib.Path, target: ReleaseTarget, signing: MacSigning) -> None:
    _run(["xattr", "-cr", str(stage)])
    plan = signing_plan(stage, target)
    for step in plan:
        _run(codesign_command(step, signing))
    for step in plan:
        _run(["codesign", "--verify", "--strict", "--verbose=2", str(step.path)])


def readme_text(target: ReleaseTarget) -> str:
    notes = "\n".join(target.readme_notes)
    if target.installer:
        return f"""{target.display_name} {target.version} for {target.id}

This package installs {target.display_name} in {target.install_directory}
and links {target.command_link} to it. No system Node.js installation is required.

Check the installation:
  {target.tool} self-check

{target.readme_run}:
  {target.tool} {target.run}

To uninstall:
  sudo rm -rf {target.install_directory} {target.command_link}
  sudo pkgutil --forget {target.package_identifier}

{notes}
"""
    invocation = f".\\{target.executable}" if target.windows else f"./{target.executable}"
    return f"""{target.display_name} {target.version} for {target.id}

Keep this directory intact. No system Node.js installation is required.

Check the installation:
  {invocation} self-check

{target.readme_run}:
  {invocation} {target.run}

{notes}
"""


def _normalized_mode(relative: pathlib.PurePath, target: ReleaseTarget) -> int:
    return 0o755 if relative.as_posix() in target.executables else 0o644


def _write_zip(stage: pathlib.Path, target: ReleaseTarget, archive: pathlib.Path) -> None:
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as output:
        for source in sorted(path for path in stage.rglob("*") if path.is_file()):
            relative = pathlib.PurePosixPath(target.directory) / source.relative_to(stage).as_posix()
            info = zipfile.ZipInfo(relative.as_posix(), (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (_normalized_mode(relative.relative_to(target.directory), target) & 0xFFFF) << 16
            output.writestr(info, source.read_bytes())


def _write_tar(stage: pathlib.Path, target: ReleaseTarget, archive: pathlib.Path) -> None:
    with archive.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=9) as compressed:
        with tarfile.open(fileobj=compressed, mode="w") as output:
            for source in sorted(path for path in stage.rglob("*") if path.is_file()):
                relative = pathlib.PurePosixPath(target.directory) / source.relative_to(stage).as_posix()
                info = tarfile.TarInfo(relative.as_posix())
                info.size = source.stat().st_size
                info.mode = _normalized_mode(relative.relative_to(target.directory), target)
                info.mtime = info.uid = info.gid = 0
                info.uname = info.gname = ""
                with source.open("rb") as contents:
                    output.addfile(info, contents)


def preinstall_script(target: ReleaseTarget) -> str:
    # An upgrade replaces the whole tree, so the installation always matches this package's manifest.
    return f"""#!/bin/sh
set -eu
rm -rf "$3{target.install_directory}"
"""


def _write_pkg(stage: pathlib.Path, target: ReleaseTarget, signing: MacSigning, package: pathlib.Path) -> None:
    for path in [stage, *stage.rglob("*")]:
        mode = 0o755 if path.is_dir() else _normalized_mode(path.relative_to(stage), target)
        path.chmod(mode)
    work = stage.parent
    payload = work / "payload"
    installation = payload.joinpath(*target.install_directory.parts[1:])
    installation.parent.mkdir(parents=True)
    stage.rename(installation)
    link = payload.joinpath(*target.command_link.parts[1:])
    link.parent.mkdir(parents=True)
    link.symlink_to(os.path.relpath(installation / target.executable, link.parent))
    scripts = work / "scripts"
    scripts.mkdir()
    (scripts / "preinstall").write_text(preinstall_script(target), encoding="utf8")
    (scripts / "preinstall").chmod(0o755)
    component = work / "component.pkg"
    _run([
        "pkgbuild",
        "--root", str(payload),
        "--identifier", target.package_identifier,
        "--version", target.version,
        "--install-location", "/",
        "--scripts", str(scripts),
        str(component),
    ])
    installer_signature = [] if signing.adhoc else ["--sign", signing.installer]
    _run(["productbuild", "--package", str(component), *installer_signature, str(package)])


def package_target(target: ReleaseTarget) -> pathlib.Path:
    _assert_native_host(target)
    signing = mac_signing(os.environ) if target.installer else None
    DIST.mkdir(parents=True, exist_ok=True)
    archive = DIST / artifact_name(target, signing)
    with tempfile.TemporaryDirectory(prefix=f"{target.tool}-portable-") as temporary:
        # pnpm links workspace packages relative to the path it is given. On macOS the temporary
        # directory sits behind the /var symlink, so stage under its resolved path.
        work = pathlib.Path(temporary).resolve()
        stage = work / target.directory
        stage.mkdir()
        _deploy_application(stage, target)
        _flatten_node_modules(stage / "app", target.package)
        missing = [path for path in target.native_executables if not (stage / path).is_file()]
        if missing:
            raise ValueError(f"{target.package} build did not stage its native executables: {missing}")
        if target.onnx_runtime:
            _prune_onnx_runtime(stage / "app", target)
        runtime_archive = _download_runtime(target, work)
        _extract_node_files(runtime_archive, target, stage)
        if target.installer:
            check_node_entitlements(stage / target.private_node)
        entry = stage / "app/bin" / f"{target.tool}.js"
        # A package whose models are too large to ship downloads them on first use instead.
        if target.bundle_models:
            _run([str(stage / target.private_node), str(entry), "download-models", "--cache-dir", str(stage / "models")], cwd=stage)
        _build_launcher(stage, target)
        shutil.copy2(target.package_dir / "LICENSE", stage / "LICENSE")
        shutil.copy2(target.package_dir / "NOTICE", stage / "NOTICE")
        if target.onnx_runtime:
            (stage / "licenses/onnxruntime").mkdir(parents=True)
            shutil.copy2(HERE / "licenses/onnxruntime-LICENSE", stage / "licenses/onnxruntime/LICENSE")
        _copy_dependency_licenses(stage / "app", stage / "licenses/npm")
        (stage / "README.txt").write_text(readme_text(target), encoding="utf8")
        if target.installer:
            _sign_macos(stage, target, signing)
        if target.windows:
            _deploy_vc_runtime(stage)
        if target.id.startswith("windows-"):
            windows_signing.sign_tree(stage, target.executables)
        descriptor = scanner_descriptor.build_scanner_descriptor_from_repo(
            ROOT,
            app_id=target.app,
            version=target.version,
            target=target.id,
            executable=target.executable,
            archive_layout="single-top-dir",
            notices=["LICENSE", "NOTICE"],
        )
        if descriptor is not None:
            (stage / "scanner.json").write_bytes(
                (json.dumps(descriptor, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")
            )
        manifest = create_manifest(stage, target.version, target.id)
        (stage / "manifest.json").write_bytes(
            (json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")
        )
        if target.installer:
            _write_pkg(stage, target, signing, archive)
        elif target.archive_kind == "zip":
            _write_zip(stage, target, archive)
        else:
            _write_tar(stage, target, archive)
    checksum = _sha256(archive)
    archive.with_name(archive.name + ".sha256").write_text(f"{checksum}  {archive.name}\n", encoding="ascii")
    archive.with_name(archive.name + ".validation.txt").unlink(missing_ok=True)
    return archive


def _safe_archive_path(name: str) -> pathlib.PurePosixPath:
    path = pathlib.PurePosixPath(name.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts:
        raise ValueError(f"unsafe archive path: {name}")
    return path


def _extract_archive(archive: pathlib.Path, destination: pathlib.Path) -> None:
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as source:
            for member in source.infolist():
                path = _safe_archive_path(member.filename)
                if member.is_dir():
                    continue
                target = destination.joinpath(*path.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(source.read(member))
                target.chmod((member.external_attr >> 16) & 0o777 or 0o644)
    else:
        with tarfile.open(archive, "r:gz") as source:
            for member in source.getmembers():
                path = _safe_archive_path(member.name)
                if not member.isfile():
                    raise ValueError(f"portable archive contains a non-file entry: {member.name}")
                contents = source.extractfile(member)
                if contents is None:
                    raise ValueError(f"cannot read archive entry: {member.name}")
                target = destination.joinpath(*path.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(contents.read())
                target.chmod(member.mode)


def _verify_manifest(root: pathlib.Path, target: ReleaseTarget) -> None:
    manifest = _read_json(root / "manifest.json")
    if manifest["version"] != target.version or manifest["target"] != target.id:
        raise ValueError("portable manifest identity mismatch")
    recorded = {entry["path"]: entry for entry in manifest["files"]}
    actual = create_manifest(root, target.version, target.id)["files"]
    if [entry["path"] for entry in actual] != list(recorded):
        raise ValueError("portable manifest file list mismatch")
    for entry in actual:
        if entry != recorded[entry["path"]]:
            raise ValueError(f"portable manifest checksum mismatch: {entry['path']}")


HOME_VARIABLES = ("HOME", "USERPROFILE", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME")


def isolated_home_environment(home: pathlib.Path) -> dict:
    environment = os.environ.copy()
    for name in HOME_VARIABLES:
        environment[name] = str(home)
    return environment


def check_home_untouched(home: pathlib.Path, target: ReleaseTarget) -> None:
    written = sorted(path.relative_to(home).as_posix() for path in home.rglob("*") if path.is_file())
    if written:
        raise ValueError(f"{target.tool} wrote outside its output directory: {written}")


def _exercise(repo: pathlib.Path, target: ReleaseTarget, root: pathlib.Path, executable: pathlib.Path) -> tuple[dict, str]:
    _verify_manifest(root, target)
    descriptor_path = root / "scanner.json"
    if descriptor_path.is_file():
        descriptor = scanner_descriptor.validate_scanner_descriptor(_read_json(descriptor_path))
        if (
            descriptor["app"] != target.app
            or descriptor["version"] != target.version
            or descriptor["target"] != target.id
            or descriptor["executable"] != target.executable
        ):
            raise ValueError("scanner.json identity mismatch against release target")
    with tempfile.TemporaryDirectory(prefix=f"{target.tool}-home-") as temporary:
        home = pathlib.Path(temporary)
        report, validation = _exercise_in(repo, target, root, executable, isolated_home_environment(home))
        check_home_untouched(home, target)
    return report, validation


def _exercise_in(repo: pathlib.Path, target: ReleaseTarget, root: pathlib.Path, executable: pathlib.Path, environment: dict) -> tuple[dict, str]:
    # The report is standard output alone; ONNX Runtime may log to standard error.
    self_check = subprocess.run(
        [str(executable), "self-check"],
        cwd=root.parent,
        env=environment,
        check=True,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        report = json.loads(self_check.stdout)
    except json.JSONDecodeError as error:
        raise ValueError(f"self-check printed no JSON report:\n{self_check.stdout}\n{self_check.stderr}") from error
    expected_runtime = (root / target.private_node).resolve()
    if pathlib.Path(report["executable"]).resolve() != expected_runtime:
        raise ValueError(f"{target.tool} used a Node runtime outside {root}")
    if report.get("onnxRuntime") != target.onnx_runtime or report["node"] != f"v{target.node_version}":
        raise ValueError("portable runtime version mismatch")
    validation = _run(["node", str(target.validation), "--executable", str(executable)], cwd=repo, env=environment)
    return report, validation.stdout


def _check_command_link(link: pathlib.Path, root: pathlib.Path, target: ReleaseTarget) -> None:
    if not link.is_symlink() or link.resolve() != (root / target.executable).resolve():
        raise ValueError(f"{link} must be a symlink to {root / target.executable}")


def _expected_team(environment) -> str:
    team = environment.get("EXPECTED_TEAM_ID", "")
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        raise ValueError("set EXPECTED_TEAM_ID to the 10-character release signing team")
    return team


def _embedded_entitlements(path: pathlib.Path) -> dict:
    result = subprocess.run(
        ["codesign", "-d", "--entitlements", "-", "--xml", str(path)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    return plistlib.loads(result.stdout) if result.stdout.strip() else {}


def check_signature(step: SigningStep, signing: MacSigning, team: str | None) -> None:
    _run(["codesign", "--verify", "--strict", "--verbose=2", str(step.path)])
    details = _run(["codesign", "-dv", "--verbose=4", str(step.path)]).stdout
    if not re.search(r"^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b", details, re.MULTILINE):
        raise ValueError(f"{step.path} is not signed with the hardened runtime")
    if signing.adhoc:
        required = ["Signature=adhoc"]
    else:
        required = [f"TeamIdentifier={team}", "Timestamp=", "Authority=Developer ID Application: "]
    for line in required:
        if not re.search(rf"^{re.escape(line)}", details, re.MULTILINE):
            raise ValueError(f"{step.path} signature lacks {line}")
    expected = plistlib.loads(step.entitlements.read_bytes()) if step.entitlements else {}
    if _embedded_entitlements(step.path) != expected:
        raise ValueError(f"{step.path} has unexpected entitlements")


def check_pkg(target: ReleaseTarget, package: pathlib.Path, signing: MacSigning) -> str:
    """Check an installer without installing it, and return pkgutil's signature report."""
    # notarize_macos.sh calls this from dist/ with a relative name, while _run works from the repository root.
    package = package.resolve()
    report = subprocess.run(
        ["pkgutil", "--check-signature", str(package)],
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    ).stdout
    team = None
    if signing.adhoc:
        if "Status: no signature" not in report:
            raise ValueError(f"an ad hoc test installer must be unsigned: {package}\n{report}")
    else:
        team = _expected_team(os.environ)
        signed = "Status: signed by a developer certificate" in report
        if not signed or not re.search(rf"Developer ID Installer: .*\({team}\)", report):
            raise ValueError(f"{package} is not signed by a Developer ID Installer of team {team}:\n{report}")
    with tempfile.TemporaryDirectory(prefix=f"{target.tool}-pkg-") as temporary:
        expanded = pathlib.Path(temporary) / "expanded"
        _run(["pkgutil", "--expand-full", str(package), str(expanded)])
        payloads = sorted(expanded.glob("*/Payload"))
        if len(payloads) != 1:
            raise ValueError(f"{package} must contain exactly one component payload")
        root = payloads[0].joinpath(*target.install_directory.parts[1:])
        _check_command_link(payloads[0].joinpath(*target.command_link.parts[1:]), root, target)
        _verify_manifest(root, target)
        for step in signing_plan(root, target):
            check_signature(step, signing, team)
    return report


def verify_target(repo: pathlib.Path, target: ReleaseTarget) -> pathlib.Path:
    _assert_native_host(target)
    signing = mac_signing(os.environ) if target.installer else None
    archive = DIST / artifact_name(target, signing)
    checksum_file = archive.with_name(archive.name + ".sha256")
    expected = checksum_file.read_text(encoding="ascii").split()[0]
    if _sha256(archive) != expected:
        raise ValueError("portable archive checksum mismatch")
    receipt = archive.with_name(archive.name + ".validation.txt")
    evidence = ""
    if target.installer:
        # Notarization leaves its evidence in the receipt; it follows this run's results.
        evidence = receipt.read_text(encoding="utf8") if receipt.exists() else ""
        check_pkg(target, archive, signing)
        _run(["sudo", "installer", "-pkg", str(archive), "-target", "/"])
        root = pathlib.Path(target.install_directory)
        executable = pathlib.Path(target.command_link)
        _check_command_link(executable, root, target)
        report, validation = _exercise(repo, target, root, executable)
    else:
        with tempfile.TemporaryDirectory(prefix=f"{target.tool} archive check ") as temporary:
            extracted = pathlib.Path(temporary)
            _extract_archive(archive, extracted)
            root = extracted / target.directory
            if target.id.startswith("windows-"):
                windows_signing.verify_tree(root, target.executables, native=True)
            if target.windows:
                problems = vc_runtime_problems(root)
                if problems:
                    raise ValueError("portable archive lacks a usable Visual C++ runtime:\n" + "\n".join(problems))
            if target.id.startswith("linux-"):
                problems = linux_abi.linux_abi_problems(root)
                if problems:
                    raise ValueError("portable Linux archive exceeds the glibc/libstdc++ ABI baseline:\n" + "\n".join(problems))
            report, validation = _exercise(repo, target, root, root / target.executable)
    receipt.write_text(
        f"PASS {target.id}\narchive_sha256={expected}\nself_check={json.dumps(report, sort_keys=True)}\n{validation}{evidence}",
        encoding="utf8",
    )
    return receipt


def xar_is_signed(path: pathlib.Path) -> bool:
    """Whether a flat installer package's table of contents carries a signature."""
    with path.open("rb") as source:
        header = source.read(28)
        if header[:4] != b"xar!":
            raise ValueError(f"{path.name} is not a flat installer package")
        size, _, compressed = struct.unpack_from(">HHQ", header, 4)
        source.seek(size)
        contents = zlib.decompress(source.read(compressed))
    return b"<signature " in contents


def verify_release_set(repo: pathlib.Path, package_dir: str, directory: pathlib.Path) -> None:
    present = {path.name for path in directory.iterdir() if path.is_file()}
    adhoc = sorted(name for name in present if "-adhoc." in name)
    if adhoc:
        raise ValueError(f"ad hoc test installers cannot be released: {adhoc}")
    release = _read_json(repo / package_dir / "release.json")
    expected = set()
    for target_id in release["targets"]:
        target = load_target(repo, package_dir, target_id)
        expected.update((target.archive_name, target.archive_name + ".sha256", target.archive_name + ".validation.txt"))
        archive = directory / target.archive_name
        checksum = (directory / (target.archive_name + ".sha256")).read_text(encoding="ascii").split()[0]
        if _sha256(archive) != checksum:
            raise ValueError(f"release checksum mismatch: {target.archive_name}")
        receipt = (directory / (target.archive_name + ".validation.txt")).read_text(encoding="utf8")
        if not receipt.startswith(f"PASS {target.id}\n"):
            raise ValueError(f"release validation receipt is missing: {target.id}")
        if target.id.startswith("windows-"):
            windows_signing.verify_zip(archive, target.executables)
        if target.installer and not xar_is_signed(archive):
            raise ValueError(f"release installer is unsigned: {target.archive_name}")
        if target.installer and "source=Notarized Developer ID" not in receipt:
            raise ValueError(f"release installer has no notarization evidence: {target.archive_name}")
    if present != expected:
        raise ValueError(f"release asset set differs: expected {sorted(expected)}, found {sorted(present)}")


def installer_target(repo: pathlib.Path, package_dir: str) -> ReleaseTarget:
    release = _read_json(repo / package_dir / "release.json")
    installers = [target_id for target_id, target in release["targets"].items() if target["archive"] == "pkg"]
    if len(installers) != 1:
        raise ValueError(f"{package_dir} must declare exactly one installer target")
    return load_target(repo, package_dir, installers[0])


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("package", "verify", "artifact", "verify-release-set", "check-pkg"))
    parser.add_argument("package_dir", help="package directory, for example packages/topofit")
    parser.add_argument(
        "value",
        help="release target, the release asset directory for verify-release-set, or the .pkg for check-pkg",
    )
    arguments = parser.parse_args()
    if arguments.command == "verify-release-set":
        verify_release_set(ROOT, arguments.package_dir, pathlib.Path(arguments.value))
        print(f"PASS complete portable release set for {arguments.package_dir}")
        return
    if arguments.command == "check-pkg":
        target = installer_target(ROOT, arguments.package_dir)
        print(check_pkg(target, pathlib.Path(arguments.value), mac_signing(os.environ)))
        print(f"Verified {arguments.value}")
        return
    target = load_target(ROOT, arguments.package_dir, arguments.value)
    if arguments.command == "artifact":
        print(artifact_name(target, mac_signing(os.environ) if target.installer else None))
        return
    result = package_target(target) if arguments.command == "package" else verify_target(ROOT, target)
    print(result)


if __name__ == "__main__":
    main()
