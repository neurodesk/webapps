#!/usr/bin/env python3
"""Unit tests for scripts/lib/native_package.py."""

from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import native_package


class NativePackageTests(unittest.TestCase):
    def test_deterministic_tar_and_zip_produce_identical_hashes_and_lf_checksums(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage = root / "stage"
            stage.mkdir()
            (stage / "tool").write_bytes(b"#!/bin/sh\necho ok\n")
            (stage / "LICENSE").write_text("MIT\n", encoding="utf-8")
            manifest = native_package.write_manifest(stage, "1.2.20261230", "linux-x64")
            self.assertEqual([e["path"] for e in manifest["files"]], ["LICENSE", "tool"])

            entries = [
                (f"tool-1.2/{p.name}", p, 0o755 if p.name == "tool" else 0o644)
                for p in sorted(stage.iterdir())
            ]
            tar_a = native_package.write_deterministic_tar_gz(root / "a.tar.gz", entries)
            tar_b = native_package.write_deterministic_tar_gz(root / "b.tar.gz", entries)
            self.assertEqual(native_package.sha256_file(tar_a), native_package.sha256_file(tar_b))

            zip_a = native_package.write_deterministic_zip(root / "a.zip", entries)
            zip_b = native_package.write_deterministic_zip(root / "b.zip", entries)
            self.assertEqual(native_package.sha256_file(zip_a), native_package.sha256_file(zip_b))

            sha_path, digest = native_package.write_sha256_file(zip_a, chmod_mode=0o644)
            self.assertNotIn(b"\r", sha_path.read_bytes())
            self.assertEqual(native_package.verify_sha256_file(zip_a), digest)

            extracted = root / "extracted"
            native_package.safe_extract_archive(tar_a, extracted)
            verified = native_package.verify_manifest(extracted / "tool-1.2", "1.2.20261230", "linux-x64")
            self.assertEqual(len(verified["files"]), 2)

            (extracted / "tool-1.2" / "LICENSE").write_text("tampered\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                native_package.verify_manifest(extracted / "tool-1.2", "1.2.20261230", "linux-x64")

    def test_safe_extract_archive_blocks_path_traversal_in_zip_and_tar(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_zip = root / "escape.zip"
            with zipfile.ZipFile(bad_zip, "w") as zf:
                zf.writestr("../escape.txt", "boom")
            with self.assertRaisesRegex(ValueError, "unsafe archive path"):
                native_package.safe_extract_archive(bad_zip, root / "out1")

            bad_tar = root / "escape.tar.gz"
            with tarfile.open(bad_tar, "w:gz") as tf:
                info = tarfile.TarInfo("/etc/passwd")
                info.size = 4
                tf.addfile(info, io.BytesIO(b"boom"))
            with self.assertRaisesRegex(ValueError, "unsafe archive path"):
                native_package.safe_extract_archive(bad_tar, root / "out2")

    def test_read_cargo_version_and_checksum_mismatch_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cargo = root / "Cargo.toml"
            cargo.write_text('[package]\nname = "demo"\nversion = "0.4.20261230"\n\n[dependencies]\nfoo = "1.0"\n', encoding="utf-8")
            self.assertEqual(native_package.read_cargo_version(cargo), "0.4.20261230")

            archive = root / "demo.tar.gz"
            archive.write_bytes(b"payload")
            sha_path, _ = native_package.write_sha256_file(archive)
            archive.write_bytes(b"mutated")
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                native_package.verify_sha256_file(archive)
            sha_path.write_text(f"{hashlib.sha256(b'mutated').hexdigest()}  other.tar.gz\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "different archive"):
                native_package.verify_sha256_file(archive, check_name=True)

    def test_safe_archive_path_rejects_windows_drives_and_zip64_handles_large_members(self):
        with self.assertRaises(ValueError):
            native_package.safe_archive_path("C:/Windows/System32/evil.dll")
        with self.assertRaises(ValueError):
            native_package.safe_archive_path("D:\\evil.exe")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            big = root / "payload.bin"
            big.write_bytes(b"0123456789abcdef" * 8)
            zip_out = root / "zip64.zip"
            original_limit = zipfile.ZIP64_LIMIT
            try:
                zipfile.ZIP64_LIMIT = 64
                native_package.write_deterministic_zip(zip_out, [("payload.bin", big, 0o644)])
            finally:
                zipfile.ZIP64_LIMIT = original_limit
            extracted = root / "zip64-out"
            native_package.safe_extract_archive(zip_out, extracted)
            self.assertEqual((extracted / "payload.bin").read_bytes(), big.read_bytes())


if __name__ == "__main__":
    unittest.main()
