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
EM_X86_64 = 62
SHT_GNU_VERNEED = 0x6FFFFFFE
VER_FLG_WEAK = 0x2

# Measured baselines:
# - exes/node-cli portable bundles: launcher (Ubuntu 22.04/24.04) <= GLIBC_2.34,
#   Node 22.22.0 <= GLIBC_2.28 / GLIBCXX_3.4.25, onnxruntime-node 1.29 <= GLIBC_2.27 / GLIBCXX_3.4.22.
# - GE SIGNAWorks MR31.0 (SLES 15 SP6): GLIBC_2.38, GLIBCXX_3.4.33.
NODE_CLI_MAX_GLIBC = (2, 34)
NODE_CLI_MAX_GLIBCXX = (3, 4, 25)
NODE_CLI_MAX_CXXABI = (1, 3, 13)
NODE_CLI_MAX_GCC = (12, 0, 0)
MR31_MAX_GLIBC = (2, 38)
MR31_MAX_GLIBCXX = (3, 4, 33)

_GLIBC_RE = re.compile(r"^GLIBC_(\d+)\.(\d+)(?:\.(\d+))?$")
_GLIBCXX_RE = re.compile(r"^GLIBCXX_(\d+)\.(\d+)(?:\.(\d+))?$")
_CXXABI_RE = re.compile(r"^CXXABI_(\d+)\.(\d+)(?:\.(\d+))?$")
_GCC_RE = re.compile(r"^GCC_(\d+)\.(\d+)(?:\.(\d+))?$")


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


def elf_symbol_versions(data: bytes, *, expected_machine: int | None = EM_X86_64) -> dict[str, set[tuple[str, bool]]]:
    """Return {soname: {(version_name, is_weak), ...}} from ELF64 SHT_GNU_verneed.

    Fails closed (raises ValueError) on truncated, non-ELF64-LE, wrong-machine, or
    section-table-corrupted ELF binaries so the ABI gate can never pass silently.
    """
    if len(data) < 64 or data[:4] != ELF_MAGIC:
        raise ValueError("not a valid 64-byte ELF header")
    if data[4] != ELFCLASS64 or data[5] != ELFDATA2LSB:
        raise ValueError(f"unsupported ELF class/endianness ({data[4]}/{data[5]}); expected ELF64 little-endian")
    e_machine = struct.unpack_from("<H", data, 18)[0]
    if expected_machine is not None and e_machine != expected_machine:
        raise ValueError(f"unexpected ELF machine {e_machine}; expected {expected_machine}")
    shoff = struct.unpack_from("<Q", data, 40)[0]
    shentsize, shnum = struct.unpack_from("<HH", data, 58)
    if not shoff or not shnum or shentsize < 64:
        raise ValueError("ELF binary lacks a parseable section header table")
    if shoff + shentsize * shnum > len(data):
        raise ValueError("ELF section header table extends beyond end of file")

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
    max_cxxabi: tuple[int, ...] = NODE_CLI_MAX_CXXABI,
    max_gcc: tuple[int, ...] = NODE_CLI_MAX_GCC,
    ignore_weak: bool = True,
) -> list[str]:
    """ELF binaries requiring a newer GLIBC/GLIBCXX/CXXABI/GCC symbol version than the baseline."""
    problems: list[str] = []
    for path in _elf_files(root):
        relative = path.relative_to(root).as_posix()
        try:
            versions = elf_symbol_versions(path.read_bytes())
        except ValueError as exc:
            problems.append(f"{relative}: unparseable ELF binary ({exc})")
            continue
        bad_glibc: list[str] = []
        bad_glibcxx: list[str] = []
        bad_cxxabi: list[str] = []
        bad_gcc: list[str] = []
        for entries in versions.values():
            for name, is_weak in entries:
                if ignore_weak and is_weak:
                    continue
                if name == "GLIBC_ABI_DT_RELR" and _version_tuple_cmp((2, 36), max_glibc) > 0:
                    bad_glibc.append(name)
                    continue
                glibc = _parse_version(_GLIBC_RE, name)
                if glibc is not None and _version_tuple_cmp(glibc, max_glibc) > 0:
                    bad_glibc.append(name)
                glibcxx = _parse_version(_GLIBCXX_RE, name)
                if glibcxx is not None and _version_tuple_cmp(glibcxx, max_glibcxx) > 0:
                    bad_glibcxx.append(name)
                cxxabi = _parse_version(_CXXABI_RE, name)
                if cxxabi is not None and _version_tuple_cmp(cxxabi, max_cxxabi) > 0:
                    bad_cxxabi.append(name)
                gcc = _parse_version(_GCC_RE, name)
                if gcc is not None and _version_tuple_cmp(gcc, max_gcc) > 0:
                    bad_gcc.append(name)
        if bad_glibc:
            problems.append(
                f"{relative} requires {', '.join(sorted(set(bad_glibc)))}, newer than GLIBC_{_format_version(max_glibc)}"
            )
        if bad_glibcxx:
            problems.append(
                f"{relative} requires {', '.join(sorted(set(bad_glibcxx)))}, newer than GLIBCXX_{_format_version(max_glibcxx)}"
            )
        if bad_cxxabi:
            problems.append(
                f"{relative} requires {', '.join(sorted(set(bad_cxxabi)))}, newer than CXXABI_{_format_version(max_cxxabi)}"
            )
        if bad_gcc:
            problems.append(
                f"{relative} requires {', '.join(sorted(set(bad_gcc)))}, newer than GCC_{_format_version(max_gcc)}"
            )
    return problems
