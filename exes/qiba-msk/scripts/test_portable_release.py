#!/usr/bin/env python3
"""Unit tests for exes/qiba-msk/scripts/portable_release.py."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import portable_release


class PortableReleaseTest(unittest.TestCase):
    def test_release_version_reads_cargo_toml(self):
        version = portable_release.release_version()
        self.assertRegex(version, r"^[0-9]+\.[0-9]+\.[0-9]{8}$")

    def test_build_and_verify_windows_zip_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target_dir = root / "target"
            docs_dir = root / "docs"
            dist_dir = root / "dist"
            target_dir.mkdir()
            docs_dir.mkdir()
            (target_dir / "qiba-msk.exe").write_bytes(b"MZfake-pe-binary")
            for doc in portable_release.DOCUMENTS:
                (docs_dir / doc).write_text(f"{doc}\n", encoding="utf-8")

            prev = os.environ.get("WINDOWS_SIGNING_ENABLED")
            os.environ["WINDOWS_SIGNING_ENABLED"] = "false"
            try:
                archive = portable_release.build_archive("windows-x64", "0.1.20261219", target_dir, docs_dir, dist_dir)
            finally:
                if prev is None:
                    os.environ.pop("WINDOWS_SIGNING_ENABLED", None)
                else:
                    os.environ["WINDOWS_SIGNING_ENABLED"] = prev

            self.assertEqual(archive.name, "qiba-msk-0.1.20261219-windows-x64.zip")
            with zipfile.ZipFile(archive, "r") as zf:
                names = sorted(zf.namelist())
                self.assertEqual(names, ["LICENSE", "NOTICE", "README.md", "manifest.json", "qiba-msk.exe"])
                manifest_raw = zf.read("manifest.json")
                self.assertNotIn(b"\r\n", manifest_raw)
                manifest = json.loads(manifest_raw.decode("utf-8"))
                self.assertEqual(manifest["version"], "0.1.20261219")
                self.assertEqual(manifest["target"], "windows-x64")

            validation = portable_release.verify_archive("windows-x64", "0.1.20261219", dist_dir, skip_exec=True)
            self.assertIn("manifest_files: 4", validation.read_text(encoding="utf-8"))

    def test_build_and_verify_linux_tarball_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target_dir = root / "target"
            docs_dir = root / "docs"
            dist_dir = root / "dist"
            target_dir.mkdir()
            docs_dir.mkdir()
            (target_dir / "qiba-msk").write_bytes(b"#!/bin/sh\necho 'qiba-msk cartilage'\n")
            for doc in portable_release.DOCUMENTS:
                (docs_dir / doc).write_text(f"{doc}\n", encoding="utf-8")

            archive = portable_release.build_archive("linux-x64", "0.1.20261219", target_dir, docs_dir, dist_dir)
            self.assertEqual(archive.name, "qiba-msk-0.1.20261219-linux-x64.tar.gz")
            validation = portable_release.verify_archive("linux-x64", "0.1.20261219", dist_dir, skip_exec=True)
            text = validation.read_text(encoding="utf-8")
            self.assertIn("manifest_files: 4", text)
            self.assertIn("linux_abi: PASS", text)


if __name__ == "__main__":
    unittest.main()
