#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Fetch the pinned dmipy reference: python3 fetch_reference.py DEST."""
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import fetch_hf_manifest

if len(sys.argv) != 2:
    raise SystemExit(__doc__)
destination = Path(sys.argv[1]).resolve()
manifest = json.loads((HERE / "reference.manifest.json").read_text(encoding="utf-8"))
for entry in manifest["files"] + manifest["inputs"]:
    url = entry.get("url", manifest["base"] + entry["path"])
    fetch_hf_manifest.download_verified(url, destination / entry["path"], entry, attempts=5, log=fetch_hf_manifest.stderr_log)
print(f"NODDI_DMIPY_REFERENCE={destination}")
