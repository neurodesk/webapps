#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Download the pinned toolbox oracle, checking every cached or downloaded file.

Usage: python3 fetch_reference.py DEST
Downloads the reference maps, the slab DWI they were fitted to and the WM selection.
Prints NODDI_TOOLBOX_REFERENCE=DEST; prepare_reference.py stages the gate voxels from it.
"""

import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import fetch_hf_manifest

verified = fetch_hf_manifest.is_verified


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    destination = Path(sys.argv[1]).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((HERE / "reference.manifest.json").read_text(encoding="utf-8"))
    for entry in manifest["inputs"] + manifest["files"] + [manifest["wmSelection"]]:
        url = entry.get("url", manifest["base"] + entry["path"])
        fetch_hf_manifest.download_verified(url, destination / entry["path"], entry, attempts=5, use_tempdir=True)
    print(f"NODDI_TOOLBOX_REFERENCE={destination}")


if __name__ == "__main__":
    main()
