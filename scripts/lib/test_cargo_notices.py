#!/usr/bin/env python3
"""Unit tests for scripts/lib/cargo_notices.py."""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cargo_notices


class CargoNoticesTests(unittest.TestCase):
    def _make_crate(self, root: Path, name: str, license_expr: str, files: dict[str, str]) -> dict:
        crate_dir = root / name
        crate_dir.mkdir(parents=True)
        for filename, text in files.items():
            (crate_dir / filename).write_text(text, encoding="utf-8")
        return {
            "name": name,
            "version": "1.0.0",
            "license": license_expr,
            "manifest_path": str(crate_dir / "Cargo.toml"),
            "repository": f"https://example.org/{name}",
            "authors": ["Test Author"],
            "source": "registry+https://github.com/rust-lang/crates.io-index",
        }

    def test_selected_licenses_handles_or_and_compound_expressions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dual = self._make_crate(
                root,
                "dual-crate",
                "Apache-2.0 OR MIT",
                {"LICENSE-MIT": "MIT\nPermission is hereby granted, free of charge\n"},
            )
            compound = self._make_crate(
                root,
                "unicode-crate",
                "(MIT OR Apache-2.0) AND Unicode-3.0",
                {
                    "LICENSE-MIT": "MIT\nPermission is hereby granted, free of charge\n",
                    "LICENSE-UNICODE": "UNICODE LICENSE V3\nCopyright Unicode\n",
                },
            )
            self.assertEqual(cargo_notices.selected_licenses(dual, support_and=False), ["MIT"])
            self.assertEqual(cargo_notices.selected_licenses(compound, support_and=True), ["MIT", "Unicode-3.0"])

            greedy_md = cargo_notices.render_notices(
                ["# Greedy"],
                [dual],
                allowed=("MIT", "Apache-2.0"),
                support_and=False,
                license_word="license",
                metadata_before_selected=False,
            )
            self.assertLess(greedy_md.index("Selected license: `MIT`"), greedy_md.index("Repository: https://example.org/dual-crate"))

            deconv_md = cargo_notices.render_notices(
                ["# Deconv"],
                [compound],
                allowed=("MIT", "Apache-2.0", "Unicode-3.0"),
                support_and=True,
                license_word="licence",
                metadata_before_selected=True,
            )
            self.assertLess(deconv_md.index("Repository: https://example.org/unicode-crate"), deconv_md.index("Selected licence: `MIT`"))
            self.assertIn("Selected licence: `Unicode-3.0` from `LICENSE-UNICODE`", deconv_md)

    def test_unsupported_license_expression_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = self._make_crate(Path(tmp), "gpl-crate", "GPL-3.0-only", {"LICENSE": "GPL"})
            with self.assertRaisesRegex(ValueError, "unsupported license expression"):
                cargo_notices.selected_licenses(pkg)


if __name__ == "__main__":
    unittest.main()
