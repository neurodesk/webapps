#!/usr/bin/env python3
"""Shared macOS codesign, .pkg packaging, notarization, stapling, and verification helpers.

Consolidates the duplicated macOS release logic from:
- exes/synthseg/scripts/{store_notary_credentials,notarize_macos,verify_macos_pkg,package_macos}.sh
- exes/synthsr/scripts/{store_notary_credentials,notarize_macos,verify_macos_pkg,package_macos}.sh
- scripts/package-greedy-macos.sh
- scripts/package-syncro.py
- exes/node-cli/scripts/portable_release.py

Python standard library only so Rust-only macOS runners without Node.js can run it directly.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Iterable, Mapping, Sequence

TEAM_ID_RE = re.compile(r"^[A-Z0-9]{10}\Z")
VERSION_RE = re.compile(r"^[A-Za-z0-9._-]+\Z")
BUILD_PATH_LEAK_RE = re.compile(r"/opt/homebrew|/usr/local/lib|/target/")


@dataclass(frozen=True)
class MacSigning:
    """Developer ID identities for a release, or ad hoc signing ('-') and no installer identity."""

    application: str
    installer: str | None

    @property
    def adhoc(self) -> bool:
        return self.installer is None


def mac_signing_from_env(environment: Mapping[str, str] | None = None) -> MacSigning:
    env = os.environ if environment is None else environment
    application = env.get("MACOS_SIGN_IDENTITY") or "-"
    installer = env.get("MACOS_INSTALLER_IDENTITY") or None
    if (application == "-") != (installer is None):
        raise ValueError("a signed installer needs both MACOS_SIGN_IDENTITY and MACOS_INSTALLER_IDENTITY")
    return MacSigning(application, installer)


def validate_team_id(team: str | None) -> str:
    if not team or not TEAM_ID_RE.fullmatch(team):
        raise ValueError("set EXPECTED_TEAM_ID to the 10-character release signing team")
    return team


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def codesign_command(
    path: Path,
    signing: MacSigning,
    *,
    entitlements: Path | None = None,
    hardened_adhoc: bool = True,
) -> list[str]:
    if signing.adhoc and not hardened_adhoc:
        entitlement_args = ["--entitlements", str(entitlements)] if entitlements else []
        return ["codesign", "--force", *entitlement_args, "--sign", signing.application, str(path)]
    timestamp = "--timestamp=none" if signing.adhoc else "--timestamp"
    entitlement_args = ["--entitlements", str(entitlements)] if entitlements else []
    return [
        "codesign",
        "--force",
        "--options",
        "runtime",
        timestamp,
        *entitlement_args,
        "--sign",
        signing.application,
        str(path),
    ]


def codesign_binary(
    path: Path,
    signing: MacSigning,
    *,
    entitlements: Path | None = None,
    hardened_adhoc: bool = True,
    verify: bool = True,
    team: str | None = None,
) -> None:
    subprocess.run(
        codesign_command(path, signing, entitlements=entitlements, hardened_adhoc=hardened_adhoc),
        check=True,
    )
    if verify:
        subprocess.run(["codesign", "--verify", "--strict", "--verbose=2", str(path)], check=True)
    if team:
        details = subprocess.check_output(
            ["codesign", "-dv", "--verbose=4", str(path)],
            stderr=subprocess.STDOUT,
            text=True,
        )
        if f"TeamIdentifier={team}" not in details.splitlines():
            raise ValueError(f"{Path(path).name}: wrong signing team")


def embedded_entitlements(path: Path) -> dict:
    result = subprocess.run(
        ["codesign", "-d", "--entitlements", "-", "--xml", str(path)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    return plistlib.loads(result.stdout) if result.stdout.strip() else {}


def verify_binary_signature(
    path: Path,
    *,
    signing: MacSigning | None = None,
    allow_adhoc: bool = False,
    team: str | None = None,
    require_hardened: bool = False,
    expected_entitlements: Path | None = None,
) -> None:
    subprocess.run(["codesign", "--verify", "--strict", "--verbose=2", str(path)], check=True)
    is_adhoc = signing.adhoc if signing is not None else allow_adhoc
    if require_hardened or not is_adhoc:
        details = subprocess.check_output(
            ["codesign", "-dv", "--verbose=4", str(path)],
            stderr=subprocess.STDOUT,
            text=True,
        )
        if require_hardened and not re.search(
            r"^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b", details, re.MULTILINE
        ):
            raise ValueError(f"{path} is not signed with the hardened runtime")
        if is_adhoc:
            required = ["Signature=adhoc"]
        else:
            expected_team = validate_team_id(team)
            required = [f"TeamIdentifier={expected_team}", "Authority=Developer ID Application:"]
            if require_hardened:
                required.append("Timestamp=")
        for marker in required:
            if not re.search(rf"^{re.escape(marker)}", details, re.MULTILINE):
                raise ValueError(f"{path} signature lacks {marker}")
    if expected_entitlements is not None or signing is not None:
        expected = plistlib.loads(expected_entitlements.read_bytes()) if expected_entitlements else {}
        if embedded_entitlements(path) != expected:
            raise ValueError(f"{path} has unexpected entitlements")


def parse_otool_rpaths(otool_l_output: str) -> list[str]:
    rpaths: list[str] = []
    in_rpath = False
    for line in otool_l_output.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "cmd":
            in_rpath = parts[1] == "LC_RPATH"
        elif in_rpath and len(parts) >= 2 and parts[0] == "path":
            rpaths.append(parts[1])
    return rpaths


def parse_otool_minos(otool_l_output: str) -> str | None:
    for line in otool_l_output.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "minos":
            return parts[1]
    return None


def parse_otool_deps(otool_deps_output: str) -> list[str]:
    deps: list[str] = []
    for line in otool_deps_output.splitlines()[1:]:
        parts = line.split()
        if parts:
            deps.append(parts[0])
    return deps


def check_macho_dependencies(
    binary: Path,
    *,
    allowed_prefixes: Sequence[str] = ("/usr/lib/", "/System/"),
    allowed_exact: Iterable[str] = (),
    required_rpaths: Iterable[str] = (),
    minos: str | None = None,
    forbid_build_paths: bool = True,
) -> None:
    allowed_exact_set = set(allowed_exact)
    commands_out = subprocess.check_output(["otool", "-l", str(binary)], text=True)
    rpaths = parse_otool_rpaths(commands_out)
    for rpath in rpaths:
        if rpath.startswith("/"):
            raise ValueError(f"Absolute build-host RPATH in {binary}: {rpath}")
    for req in required_rpaths:
        if req not in rpaths:
            raise ValueError(f"Missing packaged runtime RPATH {req!r} in {binary}")
    if minos is not None:
        actual_minos = parse_otool_minos(commands_out)
        if actual_minos != minos:
            raise ValueError(f"{binary} targets macOS {actual_minos}, expected {minos}")

    deps_out = subprocess.check_output(["otool", "-L", str(binary)], text=True)
    deps = parse_otool_deps(deps_out)
    foreign = [
        dep
        for dep in deps
        if not any(dep.startswith(prefix) for prefix in allowed_prefixes) and dep not in allowed_exact_set
    ]
    if foreign:
        raise ValueError(f"non-system dependencies in {binary}:\n  " + "\n  ".join(foreign))
    if forbid_build_paths:
        for line in deps_out.splitlines()[1:]:
            if BUILD_PATH_LEAK_RE.search(line):
                raise ValueError(f"build-machine library path leaked in {binary}: {line.strip()}")


def build_pkg(
    payload_root: Path,
    *,
    identifier: str,
    version: str,
    output_pkg: Path,
    installer_identity: str | None = None,
    scripts_dir: Path | None = None,
    install_location: str = "/",
) -> Path:
    output_pkg = Path(output_pkg)
    output_pkg.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="neurodesk-pkgbuild-") as tmp:
        component = Path(tmp) / "component.pkg"
        pkgbuild_cmd = [
            "pkgbuild",
            "--root",
            str(payload_root),
            "--identifier",
            identifier,
            "--version",
            version,
            "--install-location",
            install_location,
        ]
        if scripts_dir is not None:
            pkgbuild_cmd.extend(["--scripts", str(scripts_dir)])
        pkgbuild_cmd.append(str(component))
        subprocess.run(pkgbuild_cmd, check=True)
        sign_args = ["--sign", installer_identity] if installer_identity else []
        subprocess.run(
            ["productbuild", "--package", str(component), *sign_args, str(output_pkg)],
            check=True,
        )
    return output_pkg


def stapler_with_retry(
    action: str,
    pkg: Path,
    *,
    attempts: int = 4,
    retry_seconds: int | None = None,
    sleep=None,
) -> str:
    """Run `xcrun stapler <action> <pkg>` retrying transient CloudKit connection drops."""
    base_wait = (
        int(os.environ.get("STAPLER_RETRY_SECONDS", "20"))
        if retry_seconds is None
        else retry_seconds
    )
    sleep_fn = sleep or time.sleep
    last: subprocess.CompletedProcess[str] | None = None
    for attempt in range(1, attempts + 1):
        last = subprocess.run(
            ["xcrun", "stapler", action, str(pkg)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        if last.returncode == 0:
            return last.stdout
        if attempt == attempts:
            sys.stderr.write(last.stdout)
            raise subprocess.CalledProcessError(last.returncode, last.args, output=last.stdout)
        sleep_fn(attempt * base_wait)
    assert last is not None
    raise subprocess.CalledProcessError(last.returncode, last.args, output=last.stdout)


def check_pkg_signature(pkg: Path, *, allow_adhoc: bool = False, team: str | None = None) -> str:
    proc = subprocess.run(
        ["pkgutil", "--check-signature", str(pkg)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    output = proc.stdout
    if proc.returncode != 0:
        if not (allow_adhoc and "no signature" in output):
            raise ValueError(output.strip() or f"pkgutil --check-signature failed for {pkg}")
    if allow_adhoc:
        return output
    if "Status: signed by a developer certificate" not in output:
        raise ValueError(f"{pkg} is unsigned or invalid:\n{output}")
    if team is not None:
        expected_team = validate_team_id(team)
        if not re.search(rf"Developer ID Installer: .*\({expected_team}\)", output):
            raise ValueError(f"Unexpected package signing team (expected {expected_team}):\n{output}")
    return output


def notarize_pkg(
    pkg: Path,
    profile: str,
    *,
    verifier: Sequence[str] | None = None,
    require_team_env: bool = False,
    script_name: str = "notarize_macos.sh",
) -> Path:
    pkg = Path(pkg)
    if require_team_env and not os.environ.get("EXPECTED_TEAM_ID"):
        raise ValueError("set EXPECTED_TEAM_ID to the release signing team")
    if not pkg.is_file():
        raise FileNotFoundError(f"{script_name}: file not found: {pkg}")

    sig_proc = subprocess.run(
        ["pkgutil", "--check-signature", str(pkg)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    if sig_proc.returncode != 0 or "Status: signed by a developer certificate" not in sig_proc.stdout:
        raise ValueError(
            f"{script_name}: {pkg} is unsigned or invalid. "
            "Set MACOS_INSTALLER_IDENTITY and run 'make macos-pkg'."
        )

    subprocess.run(
        ["xcrun", "notarytool", "submit", str(pkg), "--keychain-profile", profile, "--wait"],
        check=True,
    )
    stapler_with_retry("staple", pkg)

    chunks: list[str] = []
    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    chunks.append(f"{timestamp} {script_name} {pkg}\n")
    chunks.append(stapler_with_retry("validate", pkg))
    chunks.append(
        subprocess.check_output(
            ["pkgutil", "--check-signature", str(pkg)],
            stderr=subprocess.STDOUT,
            text=True,
        )
    )
    if verifier:
        verify_proc = subprocess.run(
            [*verifier, str(pkg)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        chunks.append(verify_proc.stdout)
        if verify_proc.returncode != 0:
            sys.stdout.write("".join(chunks))
            raise subprocess.CalledProcessError(verify_proc.returncode, verify_proc.args, output=verify_proc.stdout)

    chunks.append(
        subprocess.check_output(
            ["spctl", "--assess", "--type", "install", "--verbose=4", str(pkg)],
            stderr=subprocess.STDOUT,
            text=True,
        )
    )
    digest_line = f"{_sha256_file(pkg)}  {pkg}\n"
    pkg.with_name(pkg.name + ".sha256").write_bytes(digest_line.encode("utf-8"))
    chunks.append(digest_line)

    evidence = "".join(chunks)
    log_path = pkg.with_name(pkg.name + ".validation.txt")
    log_path.write_bytes(evidence.encode("utf-8"))
    sys.stdout.write(evidence)
    print(f"Notarized, stapled and Gatekeeper-validated {pkg} (evidence: {log_path})")
    return log_path


def _find_expanded_file(expanded: Path, suffix: str) -> Path:
    suffix_norm = suffix.lstrip("/")
    for candidate in sorted(expanded.rglob(Path(suffix_norm).name)):
        if candidate.is_file() and candidate.as_posix().endswith("/" + suffix_norm):
            return candidate
    raise FileNotFoundError(f"package does not install /{suffix_norm}")


def verify_pkg(
    pkg: Path,
    *,
    binaries: Sequence[str],
    self_check_binary: str,
    self_check_args: Sequence[str] = ("--self-check",),
    allow_adhoc: bool = False,
    allowed_exact: Iterable[str] = (),
    required_rpaths: Mapping[str, Sequence[str]] | None = None,
    script_name: str = "verify_macos_pkg.sh",
) -> int:
    pkg = Path(pkg)
    if not pkg.is_file():
        print(f"{script_name}: file not found: {pkg}", file=sys.stderr)
        return 2

    team: str | None = None
    if not allow_adhoc:
        raw_team = os.environ.get("EXPECTED_TEAM_ID", "")
        if not raw_team:
            print(
                f"{script_name}: set EXPECTED_TEAM_ID for signed verification, "
                "or use --allow-adhoc for a trusted local test build",
                file=sys.stderr,
            )
            return 2
        if not TEAM_ID_RE.fullmatch(raw_team):
            print("Invalid EXPECTED_TEAM_ID", file=sys.stderr)
            return 2
        team = raw_team

    try:
        sig_out = check_pkg_signature(pkg, allow_adhoc=allow_adhoc, team=team)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 1
    sys.stdout.write(sig_out if sig_out.endswith("\n") else sig_out + "\n")

    with tempfile.TemporaryDirectory(prefix="neurodesk-verify-") as tmp:
        expanded = Path(tmp) / "expanded"
        subprocess.run(["pkgutil", "--expand-full", str(pkg), str(expanded)], check=True)
        resolved: dict[str, Path] = {}
        for rel in binaries:
            try:
                resolved[rel] = _find_expanded_file(expanded, rel)
            except FileNotFoundError as error:
                print(f"{script_name}: {error}", file=sys.stderr)
                return 1
        rpath_map = required_rpaths or {}
        for rel in binaries:
            bin_path = resolved[rel]
            try:
                verify_binary_signature(bin_path, allow_adhoc=allow_adhoc, team=team)
                check_macho_dependencies(
                    bin_path,
                    allowed_exact=allowed_exact,
                    required_rpaths=rpath_map.get(rel, ()),
                )
            except (ValueError, subprocess.CalledProcessError) as error:
                print(f"{script_name}: {error}", file=sys.stderr)
                return 1

        exe = resolved[self_check_binary]
        exe.chmod(exe.stat().st_mode | 0o111)
        check = subprocess.run(
            [str(exe), *self_check_args],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        if check.returncode != 0:
            sys.stderr.write(check.stdout)
            return check.returncode
        for line in check.stdout.splitlines():
            print(f"  {line}")
    print(f"Verified {pkg}")
    return 0


def store_notary_credentials(profile: str, apple_id: str, team_id: str) -> None:
    print("Enter the app-specific password at Apple's secure prompt; it is stored in Keychain only.")
    subprocess.run(
        [
            "xcrun",
            "notarytool",
            "store-credentials",
            profile,
            "--apple-id",
            apple_id,
            "--team-id",
            team_id,
        ],
        check=True,
    )


def _check_macos_arm64() -> None:
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit("Apple Silicon macOS (Darwin arm64) is required")


def _check_keychain_identity(identity: str, *, codesigning: bool) -> None:
    cmd = ["security", "find-identity", "-v", *(["-p", "codesigning"] if codesigning else [])]
    output = subprocess.check_output(cmd, text=True)
    if identity not in output:
        kind = "signing" if codesigning else "installer"
        raise SystemExit(f"package_macos: {kind} identity not in Keychain: {identity}")


def package_macos_binaries(
    *,
    name: str,
    version: str,
    identifier: str,
    dist_dir: Path,
    binaries: Sequence[tuple[Path, str]],
    extra_files: Sequence[tuple[Path, str]] = (),
    self_check_dest: str | None = None,
    self_check_args: Sequence[str] = ("--self-check",),
    minos: str | None = "13.4",
    allowed_exact: Sequence[str] = (),
) -> Path:
    _check_macos_arm64()
    if not VERSION_RE.fullmatch(version):
        raise SystemExit("package_macos: bad VERSION")
    for tool in ("codesign", "pkgbuild", "productbuild", "pkgutil", "otool", "xattr"):
        if shutil.which(tool) is None:
            print(f"package_macos: missing required tool: {tool}", file=sys.stderr)
            raise SystemExit(2)

    identity = os.environ.get("MACOS_SIGN_IDENTITY") or "-"
    installer_identity = os.environ.get("MACOS_INSTALLER_IDENTITY") or None
    expected_team = os.environ.get("EXPECTED_TEAM_ID") or None
    if identity != "-":
        _check_keychain_identity(identity, codesigning=True)
        if expected_team:
            validate_team_id(expected_team)
    if installer_identity:
        _check_keychain_identity(installer_identity, codesigning=False)
    for src, _ in binaries:
        if not src.is_file():
            raise SystemExit(f"package_macos: {src} was not built")
    for src, _ in binaries:
        check_macho_dependencies(src, allowed_exact=allowed_exact, minos=minos)

    signing = MacSigning(identity, installer_identity)
    suffix = "-adhoc" if identity == "-" else ""
    dist_dir.mkdir(parents=True, exist_ok=True)
    pkg = dist_dir / f"{name}-{version}-macos-arm64{suffix}.pkg"

    with tempfile.TemporaryDirectory(prefix=f"{name}-pkg-") as tmp:
        root = Path(tmp) / "root"
        staged_bins: list[tuple[str, Path]] = []
        for src, dest_rel in binaries:
            dest = root / dest_rel.lstrip("/")
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
            dest.chmod(0o755)
            subprocess.run(["xattr", "-cr", str(dest)], check=True)
            staged_bins.append((dest_rel.lstrip("/"), dest))
        for src, dest_rel in extra_files:
            dest = root / dest_rel.lstrip("/")
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
        for _, dest in staged_bins:
            codesign_binary(
                dest,
                signing,
                hardened_adhoc=False,
                verify=True,
                team=expected_team if identity != "-" else None,
            )

        if self_check_dest:
            exe = dict(staged_bins)[self_check_dest.lstrip("/")]
            check = subprocess.run([str(exe), *self_check_args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            if check.returncode != 0:
                sys.stderr.write(check.stdout)
                raise SystemExit(check.returncode)
            for line in check.stdout.splitlines():
                print(f"  {line}")

        if not installer_identity:
            print("package_macos: MACOS_INSTALLER_IDENTITY unset; package is unsigned (local testing only)", file=sys.stderr)
        build_pkg(root, identifier=identifier, version=version, output_pkg=pkg, installer_identity=installer_identity)

    print(f"package_macos: wrote {pkg}")
    sig = subprocess.run(["pkgutil", "--check-signature", str(pkg)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for line in sig.stdout.splitlines():
        print(f"  {line}")
    for src, _ in binaries:
        print(f"{_sha256_file(src)}  {src}")
    print(f"{_sha256_file(pkg)}  {pkg}")
    return pkg


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Shared macOS signing, notarization, and .pkg verification CLI.")
    sub = parser.add_subparsers(dest="command", required=True)

    store = sub.add_parser("store-credentials")
    store.add_argument("profile")
    store.add_argument("apple_id")
    store.add_argument("team_id")

    notarize = sub.add_parser("notarize")
    notarize.add_argument("pkg")
    notarize.add_argument("profile")
    notarize.add_argument("--verifier", default=None)
    notarize.add_argument("--require-team-env", action="store_true")
    notarize.add_argument("--script-name", default="notarize_macos.sh")

    verify = sub.add_parser("verify-pkg")
    verify.add_argument("pkg")
    verify.add_argument("--binary", action="append", required=True, help="Relative path inside payload (e.g. usr/local/bin/synthseg)")
    verify.add_argument("--self-check-binary", required=True)
    verify.add_argument("--self-check-arg", action="append", default=None)
    verify.add_argument("--allow-adhoc", action="store_true")
    verify.add_argument("--allow-dep", action="append", default=[])
    verify.add_argument("--require-rpath", action="append", default=[], help="BINARY_REL=RPATH")
    verify.add_argument("--script-name", default="verify_macos_pkg.sh")

    pkg_cmd = sub.add_parser("package-pkg")
    pkg_cmd.add_argument("--name", required=True)
    pkg_cmd.add_argument("--version", required=True)
    pkg_cmd.add_argument("--identifier", required=True)
    pkg_cmd.add_argument("--dist-dir", required=True)
    pkg_cmd.add_argument("--binary", action="append", required=True, help="SRC=DEST_REL (sign order)")
    pkg_cmd.add_argument("--extra", action="append", default=[], help="SRC=DEST_REL")
    pkg_cmd.add_argument("--self-check-dest", default=None)
    pkg_cmd.add_argument("--minos", default="13.4")
    pkg_cmd.add_argument("--allow-dep", action="append", default=[])
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.command == "store-credentials":
        store_notary_credentials(args.profile, args.apple_id, args.team_id)
        return 0
    if args.command == "notarize":
        verifier = [args.verifier] if args.verifier else None
        try:
            notarize_pkg(
                Path(args.pkg),
                args.profile,
                verifier=verifier,
                require_team_env=args.require_team_env,
                script_name=args.script_name,
            )
        except (FileNotFoundError, ValueError) as error:
            print(str(error), file=sys.stderr)
            return 2
        except subprocess.CalledProcessError as error:
            return error.returncode or 1
        return 0
    if args.command == "verify-pkg":
        rpath_map: dict[str, list[str]] = {}
        for item in args.require_rpath:
            rel, rpath = item.split("=", 1)
            rpath_map.setdefault(rel, []).append(rpath)
        return verify_pkg(
            Path(args.pkg),
            binaries=args.binary,
            self_check_binary=args.self_check_binary,
            self_check_args=args.self_check_arg or ["--self-check"],
            allow_adhoc=args.allow_adhoc,
            allowed_exact=args.allow_dep,
            required_rpaths=rpath_map,
            script_name=args.script_name,
        )
    if args.command == "package-pkg":
        binaries = [(Path(src), dest) for src, dest in (item.split("=", 1) for item in args.binary)]
        extra = [(Path(src), dest) for src, dest in (item.split("=", 1) for item in args.extra)]
        package_macos_binaries(
            name=args.name,
            version=args.version,
            identifier=args.identifier,
            dist_dir=Path(args.dist_dir),
            binaries=binaries,
            extra_files=extra,
            self_check_dest=args.self_check_dest,
            minos=None if args.minos == "none" else args.minos,
            allowed_exact=args.allow_dep,
        )
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
