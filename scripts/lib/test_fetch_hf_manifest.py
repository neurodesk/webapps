#!/usr/bin/env python3
"""Unit tests for scripts/lib/fetch_hf_manifest.py."""

from __future__ import annotations

import gzip
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import unittest
import urllib.error

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch_hf_manifest


class _FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()


class FetchHfManifestTests(unittest.TestCase):
    def test_download_verified_retries_http_429_and_skips_cached_hits(self):
        payload = b"neurodesk-reference-bytes"
        entry = {
            "path": "sub/data.bin",
            "bytes": len(payload),
            "sha256": hashlib.sha256(payload).hexdigest(),
        }
        calls = 0
        waits: list[float] = []

        def fake_urlopen(url, timeout=120):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise urllib.error.HTTPError(url, 429, "Too Many Requests", {"Retry-After": "12"}, io.BytesIO(b""))
            return _FakeResponse(payload)

        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "sub/data.bin"
            downloaded = fetch_hf_manifest.download_verified(
                "https://example.invalid/sub/data.bin",
                dest,
                entry,
                attempts=3,
                urlopen=fake_urlopen,
                sleep=waits.append,
            )
            self.assertTrue(downloaded)
            self.assertEqual(calls, 2)
            self.assertEqual(waits, [12.0])
            self.assertEqual(dest.read_bytes(), payload)

            # Second call is a verified cache hit and makes zero network requests.
            downloaded_again = fetch_hf_manifest.download_verified(
                "https://example.invalid/sub/data.bin",
                dest,
                entry,
                attempts=3,
                urlopen=fake_urlopen,
                sleep=waits.append,
            )
            self.assertFalse(downloaded_again)
            self.assertEqual(calls, 2)

    def test_download_verified_rejects_corrupt_bytes_without_leaving_partial(self):
        entry = {"path": "bad.bin", "bytes": 4, "sha256": "0" * 64}
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "bad.bin"
            with self.assertRaisesRegex(ValueError, "size or sha256"):
                fetch_hf_manifest.download_verified(
                    "https://example.invalid/bad.bin",
                    dest,
                    entry,
                    attempts=1,
                    urlopen=lambda _url, timeout=120: _FakeResponse(b"abcd"),
                )
            self.assertFalse(dest.exists())
            self.assertFalse(dest.with_name("bad.bin.part").exists())

    def test_select_subset_and_gunzip_verified(self):
        manifest = {
            "subsets": {
                "clip": {"patterns": ["clip/*"]},
                "gp": {"patterns": ["gp/*.nii.gz"]},
            },
            "files": [
                {"path": "clip/a.json", "bytes": 2, "sha256": "a" * 64},
                {"path": "gp/b.nii.gz", "bytes": 3, "sha256": "b" * 64},
                {"path": "other/c.txt", "bytes": 1, "sha256": "c" * 64},
            ],
        }
        names, files = fetch_hf_manifest.select_subset(manifest, ["clip"])
        self.assertEqual(names, ["clip"])
        self.assertEqual([f["path"] for f in files], ["clip/a.json"])
        all_names, all_files = fetch_hf_manifest.select_subset(manifest, ["all"])
        self.assertEqual(all_names, ["clip", "gp"])
        self.assertEqual(len(all_files), 3)
        with self.assertRaisesRegex(ValueError, "unknown subset"):
            fetch_hf_manifest.select_subset(manifest, ["missing"])

        with tempfile.TemporaryDirectory() as tmp:
            raw = b"decompressed-oracle-json"
            gz = Path(tmp) / "oracle.json.gz"
            gz.write_bytes(gzip.compress(raw))
            out = Path(tmp) / "oracle.json"
            entry = {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
            fetch_hf_manifest.gunzip_verified(gz, out, entry)
            self.assertEqual(out.read_bytes(), raw)


if __name__ == "__main__":
    unittest.main()
