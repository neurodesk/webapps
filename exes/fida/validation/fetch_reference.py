#!/usr/bin/env python3
"""Fetch the pinned FID-A reference data for the reference tests.

    python3 exes/fida/validation/fetch_reference.py DEST

reads reference.manifest.json beside this script and builds DEST in the
FIDA_TEST_DATA layout (README.md): the example inputs, FID-A's reader exports
(ref/, ref_vfix/), its processing exports (ops/), the Philips MEGA-PRESS
example (Philips-MEGA/) and the LCModel basis sets (basis/). Then run

    FIDA_TEST_DATA=DEST FIDA_EXAMPLES=DEST PHILIPS_MEGA=DEST/Philips-MEGA \
    LCMODEL_BASIS_DIR=DEST/basis FIDA_REQUIRE_REFERENCE=1 cargo test --release

Every download is checked against the manifest's sha256 and size, and so is
every file the script derives (the sequence-renamed and VD-layout twix
variants, made by twix_rename_seq.py and twix_vb_to_vd.py). Downloads are
kept in DEST/.download, so a second run only re-checks. Needs Python 3.9+,
tar and zstd.
"""
import json
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import fetch_hf_manifest

MANIFEST = HERE / "reference.manifest.json"
sha256 = fetch_hf_manifest.sha256_file
verified = fetch_hf_manifest.is_verified


def download(url, path, entry):
    fetch_hf_manifest.download_verified(url, path, entry, attempts=5, log=lambda m: print(m, flush=True))


def place(src, dest, rel):
    fetch_hf_manifest.hardlink_or_copy(src, os.path.join(dest, rel))


def main(dest):
    m = json.loads(MANIFEST.read_text(encoding="utf-8"))
    dest = os.path.abspath(dest)
    cache = os.path.join(dest, ".download")
    stamp = os.path.join(dest, ".manifest.sha256")
    want = sha256(MANIFEST)
    if os.path.isfile(stamp) and open(stamp).read().strip() == want:
        print(f"{dest} is up to date")
        return
    for e in m["files"]:
        url = fetch_hf_manifest.hf_resolve_url(m["repository"], e["revision"], e["path"])
        local = os.path.join(cache, e["revision"][:12], e["path"])
        print(f"{e['path']} ({e['bytes'] / 1e6:.1f} MB)", flush=True)
        download(url, local, e)
        if e.get("extract"):
            subprocess.run(["tar", "--use-compress-program", "zstd -d --long=31", "-xf", local, "-C", dest], check=True)
        for rel in e.get("to", []):
            if e.get("gunzip"):
                fetch_hf_manifest.gunzip_verified(local, os.path.join(dest, rel))
            else:
                place(local, dest, rel)
    for d in m["derived"]:  # in order: a VD variant is made from its VB variant
        out = os.path.join(dest, d["to"])
        if not verified(out, d):
            os.makedirs(os.path.dirname(out), exist_ok=True)
            src = os.path.join(dest, d["from"])
            subprocess.run([sys.executable, str(HERE / d["script"]), src, out, *d.get("args", [])], check=True)
            if not verified(out, d):
                sys.exit(f"{d['to']}: {d['script']} did not reproduce the pinned sha256")
        print(f"{d['to']} (derived)", flush=True)
    for rel, src in m["copies"].items():
        place(os.path.join(dest, src), dest, rel)
    with open(stamp, "w") as f:
        f.write(want + "\n")
    print(f"{dest}: {len(m['files'])} downloads, {len(m['derived'])} derived files, {len(m['copies'])} copies")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
