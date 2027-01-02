"""Shared generator and verifier for Cargo THIRD_PARTY_NOTICES.md files.

Consolidates scripts/greedy-third-party-notices.py and scripts/deconvolution-third-party-notices.py.
Python standard library only.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Iterable, Mapping, Sequence

DEFAULT_MARKERS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "MIT": (
        ("LICENSE-MIT", "LICENSE-MIT.md", "LICENSE.md", "LICENSE", "LICENSE.txt"),
        ("Permission is hereby granted, free of charge",),
    ),
    "Apache-2.0": (
        ("LICENSE-APACHE", "LICENSE-APACHE.md", "LICENSE.md", "LICENSE", "LICENSE.txt"),
        ("Apache License", "Version 2.0, January 2004"),
    ),
    "Unicode-3.0": (
        ("LICENSE-UNICODE",),
        ("UNICODE LICENSE V3",),
    ),
}


def cargo_metadata(crate_dir: Path) -> dict:
    result = subprocess.run(
        ["cargo", "metadata", "--locked", "--format-version", "1"],
        cwd=crate_dir,
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(result.stdout)


def cargo_tree(
    crate_dir: Path,
    package: str,
    target: str,
    *,
    edges: str = "normal",
) -> set[tuple[str, str]]:
    result = subprocess.run(
        [
            "cargo",
            "tree",
            "--locked",
            # CI sets CARGO_TERM_COLOR=always; force plain output so "(*)" markers parse cleanly.
            "--color",
            "never",
            "-p",
            package,
            "--target",
            target,
            "--edges",
            edges,
            "--prefix",
            "none",
            "--format",
            "{p}",
        ],
        cwd=crate_dir,
        check=True,
        capture_output=True,
        text=True,
    )
    packages: set[tuple[str, str]] = set()
    for line in result.stdout.splitlines():
        match = re.match(r"^(\S+) v(\S+)(?: \(.+\))?$", line)
        if not match:
            raise ValueError(f"Cannot parse cargo tree package line: {line!r}")
        packages.add((match.group(1), match.group(2)))
    return packages


def package_closure(
    crate_dir: Path,
    package: str,
    targets: Iterable[str],
    *,
    edges: str = "normal",
) -> list[dict]:
    metadata = cargo_metadata(crate_dir)
    by_name_version: dict[tuple[str, str], list[dict]] = {}
    for pkg in metadata["packages"]:
        by_name_version.setdefault((pkg["name"], pkg["version"]), []).append(pkg)
    closure: set[tuple[str, str]] = set()
    for target in targets:
        closure.update(cargo_tree(crate_dir, package, target, edges=edges))
    packages: list[dict] = []
    for key in sorted(closure):
        matches = by_name_version.get(key, [])
        if len(matches) != 1:
            raise ValueError(f"Expected one metadata package for {key}, found {len(matches)}")
        if matches[0]["source"] is not None:
            packages.append(matches[0])
    return packages


def license_files(package: Mapping[str, object]) -> list[Path]:
    package_dir = Path(str(package["manifest_path"])).parent
    return sorted(
        path
        for path in package_dir.iterdir()
        if path.is_file() and re.match(r"^(licen[cs]e|copying)", path.name, re.IGNORECASE)
    )


def matching_license(
    package: Mapping[str, object],
    license_name: str,
    *,
    markers: Mapping[str, tuple[tuple[str, ...], tuple[str, ...]]] = DEFAULT_MARKERS,
) -> tuple[str, str]:
    if license_name not in markers:
        raise ValueError(f"Unsupported license choice {license_name}")
    preferred, required_markers = markers[license_name]
    files = license_files(package)
    order = {name: index for index, name in enumerate(preferred)}
    files.sort(key=lambda path: (order.get(path.name, len(order)), path.name))
    for path in files:
        text = path.read_text(encoding="utf8").strip()
        if all(marker in text for marker in required_markers):
            return path.name, text
    raise FileNotFoundError(
        f"{package['name']} {package['version']} permits {license_name}, "
        "but its cached crate has no matching license text"
    )


def selected_licenses(
    package: Mapping[str, object],
    *,
    allowed: Sequence[str] = ("MIT", "Apache-2.0", "Unicode-3.0"),
    support_and: bool = True,
) -> list[str]:
    expression = str(package.get("license") or "")
    terms = [term.strip().strip("()") for term in re.split(r"\s+AND\s+", expression)] if support_and else [expression]
    selected: list[str] = []
    for term in terms:
        alternatives = [item.strip() for item in term.split(" OR ")]
        choice = next((name for name in allowed if name in alternatives), None)
        if choice is None:
            raise ValueError(
                f"{package['name']} {package['version']} has unsupported license expression "
                f"{expression!r}; review it before distribution"
            )
        selected.append(choice)
    return selected


def render_notices(
    header_lines: Sequence[str],
    packages: Sequence[Mapping[str, object]],
    *,
    allowed: Sequence[str] = ("MIT", "Apache-2.0", "Unicode-3.0"),
    support_and: bool = True,
    license_word: str = "license",
    metadata_before_selected: bool = False,
    markers: Mapping[str, tuple[tuple[str, ...], tuple[str, ...]]] = DEFAULT_MARKERS,
) -> str:
    sections = list(header_lines)
    for package in packages:
        chosen = selected_licenses(package, allowed=allowed, support_and=support_and)
        sections.extend([
            "",
            f"## {package['name']} {package['version']}",
            "",
            f"Declared {license_word}: `{package['license']}`",
        ])
        meta_lines: list[str] = []
        if package.get("repository"):
            meta_lines.extend(["", f"Repository: {package['repository']}"])
        if package.get("authors"):
            authors = package["authors"]
            assert isinstance(authors, list)
            meta_lines.extend(["", "Authors: " + "; ".join(authors)])
        if metadata_before_selected:
            sections.extend(meta_lines)
            for license_name in chosen:
                filename, text = matching_license(package, license_name, markers=markers)
                sections.extend([
                    "",
                    f"Selected {license_word}: `{license_name}` from `{filename}`",
                    "",
                    "```text",
                    text,
                    "```",
                ])
        else:
            for license_name in chosen:
                filename, text = matching_license(package, license_name, markers=markers)
                sections.extend(["", f"Selected {license_word}: `{license_name}` from `{filename}`"])
                sections.extend(meta_lines)
                sections.extend(["", "```text", text, "```"])
    return "\n".join(sections) + "\n"


def run_notice_cli(
    *,
    description: str,
    root: Path,
    outputs: Sequence[Path],
    render_fn,
    verified_message: str | None = None,
    stale_hint: str = "",
    argv: Sequence[str] | None = None,
) -> int:
    parser = argparse.ArgumentParser(
        description=description,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args(argv)
    content = render_fn()
    if args.check:
        stale = [path for path in outputs if not path.exists() or path.read_text(encoding="utf8") != content]
        if stale:
            for path in stale:
                suffix = f"; {stale_hint}" if stale_hint else ""
                print(f"Out of date: {path.relative_to(root)}{suffix}", file=sys.stderr)
            return 1
        if verified_message:
            print(verified_message)
        elif len(outputs) == 1:
            print(f"Verified {outputs[0].relative_to(root)}")
        else:
            print(f"Verified {len(outputs)} third-party notice files")
        return 0
    for path in outputs:
        path.write_text(content, encoding="utf8")
        print(path.relative_to(root))
    return 0
