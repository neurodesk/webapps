"""Unit tests for scripts/lib/linux_abi.py static ELF ABI checks."""

from __future__ import annotations

import pathlib
import struct
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import linux_abi  # noqa: E402


def _make_elf64_verneed(specs: list[tuple[str, list[tuple[str, bool]]]]) -> bytes:
    """Build a minimal valid ELF64 LE file with a SHT_STRTAB and SHT_GNU_verneed section."""
    strtab = bytearray(b"\x00")
    offsets: dict[str, int] = {}

    def intern(value: str) -> int:
        if value not in offsets:
            offsets[value] = len(strtab)
            strtab.extend(value.encode("ascii") + b"\x00")
        return offsets[value]

    verneed = bytearray()
    for index, (soname, versions) in enumerate(specs):
        vn_file = intern(soname)
        entry_size = 16 + 16 * len(versions)
        vn_next = entry_size if index + 1 < len(specs) else 0
        verneed.extend(struct.pack("<HHIII", 1, len(versions), vn_file, 16, vn_next))
        for v_index, (v_name, is_weak) in enumerate(versions):
            vna_name = intern(v_name)
            vna_flags = linux_abi.VER_FLG_WEAK if is_weak else 0
            vna_next = 16 if v_index + 1 < len(versions) else 0
            verneed.extend(struct.pack("<IHHII", 0, vna_flags, v_index + 2, vna_name, vna_next))

    # Layout: 64-byte ELF header, strtab, verneed, then 3 section headers (NULL, STRTAB, VERNEED)
    ehdr_size = 64
    strtab_off = ehdr_size
    verneed_off = strtab_off + len(strtab)
    shoff = verneed_off + len(verneed)

    e_ident = b"\x7fELF" + bytes([linux_abi.ELFCLASS64, linux_abi.ELFDATA2LSB, 1]) + b"\x00" * 9
    ehdr = struct.pack(
        "<16sHHIQQQIHHHHHH",
        e_ident,
        2,          # ET_EXEC
        62,         # EM_X86_64
        1,          # EV_CURRENT
        0,          # e_entry
        0,          # e_phoff
        shoff,      # e_shoff
        0,          # e_flags
        64,         # e_ehsize
        0,          # e_phentsize
        0,          # e_phnum
        64,         # e_shentsize
        3,          # e_shnum
        0,          # e_shstrndx
    )
    sh_null = b"\x00" * 64
    sh_strtab = struct.pack("<IIQQQQIIQQ", 0, 3, 0, 0, strtab_off, len(strtab), 0, 0, 1, 0)
    sh_verneed = struct.pack(
        "<IIQQQQIIQQ", 0, linux_abi.SHT_GNU_VERNEED, 0, 0, verneed_off, len(verneed), 1, len(specs), 4, 0
    )
    return ehdr + bytes(strtab) + bytes(verneed) + sh_null + sh_strtab + sh_verneed


class LinuxAbiTests(unittest.TestCase):
    def test_parses_strong_and_weak_symbol_versions(self) -> None:
        elf = _make_elf64_verneed([
            ("libc.so.6", [("GLIBC_2.34", False), ("GLIBC_2.39", True)]),
            ("libstdc++.so.6", [("GLIBCXX_3.4.25", False)]),
        ])
        parsed = linux_abi.elf_symbol_versions(elf)
        self.assertEqual(parsed["libc.so.6"], {("GLIBC_2.34", False), ("GLIBC_2.39", True)})
        self.assertEqual(parsed["libstdc++.so.6"], {("GLIBCXX_3.4.25", False)})

    def test_accepts_binaries_within_baseline_and_ignores_weak_by_default(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "tool").write_bytes(
                _make_elf64_verneed([
                    ("libc.so.6", [("GLIBC_2.28", False), ("GLIBC_2.34", False), ("GLIBC_2.39", True)]),
                    ("libstdc++.so.6", [("GLIBCXX_3.4.22", False)]),
                ])
            )
            (root / "notes.txt").write_text("not an elf\n", encoding="utf8")
            self.assertEqual(linux_abi.linux_abi_problems(root), [])
            strict = linux_abi.linux_abi_problems(root, ignore_weak=False)
            self.assertEqual(len(strict), 1)
            self.assertIn("GLIBC_2.39", strict[0])

    def test_rejects_glibc_and_glibcxx_above_baseline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "runtime").mkdir()
            (root / "runtime/node").write_bytes(
                _make_elf64_verneed([
                    ("libc.so.6", [("GLIBC_2.38", False)]),
                    ("libstdc++.so.6", [("GLIBCXX_3.4.32", False)]),
                ])
            )
            problems = linux_abi.linux_abi_problems(root)
            self.assertEqual(len(problems), 2)
            self.assertIn("GLIBC_2.38", problems[0])
            self.assertIn("GLIBCXX_3.4.32", problems[1])
            self.assertEqual(
                linux_abi.linux_abi_problems(
                    root,
                    max_glibc=linux_abi.MR31_MAX_GLIBC,
                    max_glibcxx=linux_abi.MR31_MAX_GLIBCXX,
                ),
                [],
            )

    def test_fails_closed_on_truncated_or_non_elf64_binaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "bad_elf").write_bytes(b"\x7fELF" + b"\x01\x01" + b"\x00" * 58)
            problems = linux_abi.linux_abi_problems(root)
            self.assertEqual(len(problems), 1)
            self.assertIn("unparseable ELF binary", problems[0])


if __name__ == "__main__":
    unittest.main()
