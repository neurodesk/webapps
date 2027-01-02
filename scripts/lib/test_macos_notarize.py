#!/usr/bin/env python3
"""Unit tests for scripts/lib/macos_notarize.py without Apple tools or Keychain."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import macos_notarize


class MacosNotarizeTests(unittest.TestCase):
    def test_mac_signing_from_env_and_codesign_command(self):
        adhoc = macos_notarize.mac_signing_from_env({})
        self.assertTrue(adhoc.adhoc)
        self.assertEqual(
            macos_notarize.codesign_command(Path("tool"), adhoc, hardened_adhoc=True),
            ["codesign", "--force", "--options", "runtime", "--timestamp=none", "--sign", "-", "tool"],
        )
        self.assertEqual(
            macos_notarize.codesign_command(Path("tool"), adhoc, hardened_adhoc=False),
            ["codesign", "--force", "--sign", "-", "tool"],
        )
        signed = macos_notarize.mac_signing_from_env({
            "MACOS_SIGN_IDENTITY": "Developer ID Application: Test (ABCDE12345)",
            "MACOS_INSTALLER_IDENTITY": "Developer ID Installer: Test (ABCDE12345)",
        })
        self.assertFalse(signed.adhoc)
        self.assertEqual(
            macos_notarize.codesign_command(Path("node"), signed, entitlements=Path("node.plist")),
            [
                "codesign", "--force", "--options", "runtime", "--timestamp",
                "--entitlements", "node.plist",
                "--sign", "Developer ID Application: Test (ABCDE12345)", "node",
            ],
        )
        with self.assertRaisesRegex(ValueError, "both"):
            macos_notarize.mac_signing_from_env({"MACOS_SIGN_IDENTITY": "Developer ID Application: Only"})

    def test_otool_parsers_and_dependency_checks(self):
        otool_l = (
            "Load command 10\n"
            "          cmd LC_BUILD_VERSION\n"
            "        minos 13.4\n"
            "Load command 11\n"
            "          cmd LC_RPATH\n"
            "         path @executable_path/../lib/synthsr (offset 12)\n"
        )
        otool_deps = (
            "synthsr:\n"
            "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n"
            "\t@rpath/libwebgpu_dawn.dylib (compatibility version 0.0.0)\n"
        )
        self.assertEqual(macos_notarize.parse_otool_rpaths(otool_l), ["@executable_path/../lib/synthsr"])
        self.assertEqual(macos_notarize.parse_otool_minos(otool_l), "13.4")
        self.assertEqual(
            macos_notarize.parse_otool_deps(otool_deps),
            ["/usr/lib/libSystem.B.dylib", "@rpath/libwebgpu_dawn.dylib"],
        )

        def fake_otool(cmd, **_kwargs):
            return otool_l if cmd[1] == "-l" else otool_deps

        with patch.object(macos_notarize.subprocess, "check_output", side_effect=fake_otool):
            macos_notarize.check_macho_dependencies(
                Path("synthsr"),
                allowed_exact=("@rpath/libwebgpu_dawn.dylib",),
                required_rpaths=("@executable_path/../lib/synthsr",),
                minos="13.4",
            )
            with self.assertRaisesRegex(ValueError, "non-system dependencies"):
                macos_notarize.check_macho_dependencies(Path("synthsr"), minos="13.4")
            with self.assertRaisesRegex(ValueError, "expected 14.0"):
                macos_notarize.check_macho_dependencies(
                    Path("synthsr"), allowed_exact=("@rpath/libwebgpu_dawn.dylib",), minos="14.0"
                )

    def test_stapler_retries_cloudkit_errors_and_honors_backoff(self):
        attempts = []
        sleeps = []

        def fake_run(cmd, **_kwargs):
            attempts.append(cmd)
            if len(attempts) < 3:
                return subprocess.CompletedProcess(cmd, 68, stdout="Error 68\n")
            return subprocess.CompletedProcess(cmd, 0, stdout="The staple and validate action worked!\n")

        with patch.object(macos_notarize.subprocess, "run", side_effect=fake_run):
            out = macos_notarize.stapler_with_retry("staple", Path("app.pkg"), retry_seconds=5, sleep=sleeps.append)
        self.assertIn("worked", out)
        self.assertEqual(len(attempts), 3)
        self.assertEqual(sleeps, [5, 10])

    def test_validate_team_id_enforces_ten_alnum_chars(self):
        self.assertEqual(macos_notarize.validate_team_id("ABCDE12345"), "ABCDE12345")
        for bad in ("", "short", "abcde12345", "ABCDE123456", "ABCDE1234!"):
            with self.assertRaisesRegex(ValueError, "EXPECTED_TEAM_ID"):
                macos_notarize.validate_team_id(bad)

    def test_verify_pkg_rejects_missing_file_and_invalid_team(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.pkg"
            self.assertEqual(
                macos_notarize.verify_pkg(missing, binaries=["usr/local/bin/x"], self_check_binary="usr/local/bin/x"),
                2,
            )
            present = Path(tmp) / "test.pkg"
            present.write_bytes(b"pkg")
            with patch.dict(os.environ, {"EXPECTED_TEAM_ID": "invalid"}, clear=False):
                self.assertEqual(
                    macos_notarize.verify_pkg(present, binaries=["usr/local/bin/x"], self_check_binary="usr/local/bin/x"),
                    2,
                )


if __name__ == "__main__":
    unittest.main()
