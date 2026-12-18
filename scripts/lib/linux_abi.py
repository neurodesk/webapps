"""Static Linux ELF ABI baseline checks for portable command-line releases.

Mirrors the Windows Visual C++ runtime static check in exes/node-cli: parses
ELF64 SHT_GNU_verneed sections in pure Python (no readelf/objdump required) so
portable Linux x64 archives cannot silently drift above the target workstation
glibc / libstdc++ baseline (e.g. GE SIGNAWorks MR31 / SLES 15 SP6: GLIBC 2.38,
GLIBCXX 3.4.33; Node 22 / ONNX Runtime 1.29 + Rust launcher: GLIBC 2.34,
GLIBCXX 3.4.25).
"""

from __future__ import annotations

import pathlib
import re
import struct

ELF_MAGIC = b"\x7fELF"
ELFCLASS64 = 2
ELFDATA2LSB = 1
SHT_GNU_VERNEED = 0x6FFFFFFE
VER_FLG_WEAK = 0x2

# Measured baselines:
# - exes/node-cli portable bundles: launcher (Ubuntu 22.04/24.04) <= GLIBC_2.34,
#   Node 22.22.0 <= GLIBC_2.28 / GLIBCXX_3.4.25, onnxruntime-node 1.29 <= GLIBC_2.27 / GLIBCXX_3.4.22.
# - GE SIGNAWorks MR31.0 (SLES 15 SP6): GLIBC_2.38, GLIBCXX_3.4.33.
NODE_CLI_MAX_GLIBC = (2, 34)
NODE_CLI_MAX_GLIBCXX = (3, 4, 25)
MR31_MAX_GLIBC = (2, 38)
MR31_MAX_GLIBCXX = (3, 4, 33)

_GLIBC_RE = re.compile(r"^GLIBC_(\d+)\.(\d+)(?:\.(\d+))?$")
_GLIBCXX_RE = re.compile(r"^GLIBCXX_(\d+)\.(\d+)(?:\.(\d+))?$")


def _read_c_string(data: bytes, offset: int) -> str:
    if offset < 0 or offset >= len(data):
        return ""
    end = data.find(b"\0", offset)
    if end < 0:
        end = len(data)
    return data[offset:end].decode("ascii", errors="replace")


def _parse_version(pattern: re.Pattern[str], name: str) -> tuple[int, ...] | None:
    match = pattern.fullmatch(name)
    if not match:
        return None
    parts = [int(match.group(1)), int(match.group(2))]
    if match.group(3) is not None:
        parts.append(int(match.group(3)))
    return tuple(parts)


def _version_tuple_cmp(left: tuple[int, ...], right: tuple[int, ...]) -> int:
    width = max(len(left), len(right))
    a = left + (0,) * (width - len(left))
    b = right + (0,) * (width - len(right))
    return (a > b) - (a < b)


def _format_version(version: tuple[int, ...]) -> str:
    return ".".join(str(part) for part in version)


def elf_symbol_versions(data: bytes) -> dict[str, set[tuple[str, bool]]]:
    """Return {soname: {(version_name, is_weak), ...}} from ELF64 SHT_GNU_verneed."""
    if len(data) < 64 or data[:4] != ELF_MAGIC:
        return {}
    if data[4] != ELFCLASS64 or data[5] != ELFDATA2LSB:
        return {}
    shoff = struct.unpack_from("<Q", data, 40)[0]
    shentsize, shnum = struct.unpack_from("<HH", data, 58)
    if not shoff or not shnum or shentsize < 64:
        return {}
    if shoff + shentsize * shnum > len(data):
        return {}

    sections = []
    for idx in range(shnum):
        base = shoff + idx * shentsize
        sh_type, _, _, sh_offset, sh_size, sh_link = struct.unpack_from("<IQQQQL", data, base + 4)
        sections.append((sh_type, sh_offset, sh_size, sh_link))

    needed: dict[str, set[tuple[str, bool]]] = {}
    for sh_type, sh_offset, sh_size, sh_link in sections:
        if sh_type != SHT_GNU_VERNEED or sh_link >= len(sections):
            continue
        _, str_offset, str_size, _ = sections[sh_link]
        strtab = data[str_offset : str_offset + str_size]
        pos = sh_offset
        end = min(len(data), sh_offset + sh_size)
        while pos + 16 <= end:
            vn_version, vn_cnt, vn_file, vn_aux, vn_next = struct.unpack_from("<HHIII", data, pos)
            if vn_version != 1:
                break
            soname = _read_c_string(strtab, vn_file)
            bucket = needed.setdefault(soname, set())
            aux_pos = pos + vn_aux
            for _ in range(vn_cnt):
                if aux_pos + 16 > end:
                    break
                _, vna_flags, _, vna_name, vna_next = struct.unpack_from("<IHHII", data, aux_pos)
                ver_name = _read_c_string(strtab, vna_name)
                if ver_name:
                    bucket.add((ver_name, bool(vna_flags & VER_FLG_WEAK)))
                if not vna_next:
                    break
                aux_pos += vna_next
            if not vn_next:
                break
            pos += vn_next
    return needed


def _elf_files(root: pathlib.Path) -> list[pathlib.Path]:
    files = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        try:
            with path.open("rb") as source:
                if source.read(4) == ELF_MAGIC:
                    files.append(path)
        except OSError:
            continue
    return files


def linux_abi_problems(
    root: pathlib.Path,
    *,
    max_glibc: tuple[int, ...] = NODE_CLI_MAX_GLIBC,
    max_glibcxx: tuple[int, ...] = NODE_CLI_MAX_GLIBCXX,
    ignore_weak: bool = True,
) -> list[str]:
    """ELF binaries requiring a newer GLIBC or GLIBCXX symbol version than the baseline."""
    problems: list[str] = []
    for path in _elf_files(root):
        relative = path.relative_to(root).as_posix()
        versions = elf_symbol_versions(path.read_bytes())
        bad_glibc: list[str] = []
        bad_glibcxx: list[str] = []
        for entries in versions.values():
            for name, is_weak in entries:
                if ignore_weak and is_weak:
                    continue
                glibc = _parse_version(_GLIBC_RE, name)
                if glibc is not None and _version_tuple_cmp(glibc, max_glibc) > 0:
                    bad_glibc.append(name)
                glibcxx = _parse_version(_GLIBCXX_RE, name)
                if glibcxx is not None and _version_tuple_cmp(glibcxx, max_glibcxx) > 0:
                    bad_glibcxx.append(name)
        if bad_glibc:
            problems.append(
                f"{relative} requires {', '.join(sorted(set(bad_glibc)))}, newer than GLIBC_{_format_version(max_glibc)}"
            )
        if bad_glibcxx:
            problems.append(
                f"{relative} requires {', '.join(sorted(set(bad_glibcxx)))}, newer than GLIBCXX_{_format_version(max_glibcxx)}"
            )
    return problems
