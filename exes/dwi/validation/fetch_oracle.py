#!/usr/bin/env python3
"""Fetch the pinned oracle data for the exes/dwi oracle tests.

    python3 exes/dwi/validation/fetch_oracle.py DEST

reads oracle.manifest.json beside this script and puts each file in DEST at its
dataset path (the layout of neurodeskorg/webapps), so the Patch2Self oracle finds
its input at dwidenoise/validation/../../noddi/examples and the mrdegibbs
oracle finds its input at degibbs/validation/../examples. It gunzips the AMICO
oracle. Every file is checked against the manifest's size and sha256, also when
it is already in DEST; a mismatch is an error. On success the script prints the
test variables as NAME=VALUE lines (for "$GITHUB_ENV"):

    AMICO_ORACLE=DEST/noddi/validation/amico-1.5.4-oracle-ds001226.json
    DWIDENOISE_ORACLE=DEST/dwidenoise/validation
    DEGIBBS_ORACLE=DEST/degibbs/validation

Progress goes to stderr. Needs Python 3.10+ and no other packages.
"""

import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import fetch_hf_manifest

MANIFEST = HERE / "oracle.manifest.json"
log = fetch_hf_manifest.stderr_log
sha256 = fetch_hf_manifest.sha256_file
verified = fetch_hf_manifest.is_verified


def download(url, path, entry):
    if not fetch_hf_manifest.download_verified(url, path, entry, attempts=5, log=log):
        log(f"  cached, sha256 matches: {path}")


def gunzip(src, entry, dest):
    fetch_hf_manifest.gunzip_verified(src, os.path.join(dest, entry["path"]), entry)


def main(dest):
    m = json.loads(MANIFEST.read_text(encoding="utf-8"))
    dest = os.path.abspath(dest)
    for e in m["files"]:
        url = fetch_hf_manifest.hf_resolve_url(m["repository"], e["revision"], e["path"])
        local = os.path.join(dest, e["path"])
        log(f"{e['path']} ({e['bytes'] / 1e6:.1f} MB)")
        download(url, local, e)
        if "gunzip" in e:
            gunzip(local, e["gunzip"], dest)
    for name, rel in m["env"].items():
        path = os.path.join(dest, rel)
        if not os.path.exists(path):
            sys.exit(f"{name}: {path} does not exist")
        print(f"{name}={path}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
