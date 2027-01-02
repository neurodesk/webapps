#!/usr/bin/env python3
"""Fetch the pinned SynthSR model and verify it before a native build."""

import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = ROOT.parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts/lib"))
import fetch_hf_manifest

MANIFEST = REPO_ROOT / "packages/synthsr/model.manifest.json"
digest = fetch_hf_manifest.sha256_file


def main():
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    asset = manifest["assets"][0]
    destination = ROOT / "models" / asset["filename"]
    fetch_hf_manifest.download_verified(
        manifest["base_url"] + asset["filename"],
        destination,
        asset,
        attempts=3,
        exponential_backoff=True,
    )
    print(f"{destination}: OK")


if __name__ == "__main__":
    main()
