#!/usr/bin/env python3
"""Fetch named subsets of the pinned hmc reference data for the exes/dwi tests.

    python3 exes/dwi/hmc/validation/fetch_reference.py DEST SUBSET [SUBSET ...]

SUBSET is a name under "subsets" in reference.manifest.json beside this script
(decomposition, clip, gp, nifreeze-replay, shore), or `all`. The files go to DEST in
the folder's own layout (DEST/input/..., DEST/nifreeze-gp/...), so DEST can hold
several subsets and later runs add to it. A file already in DEST with the manifest's
size and sha256 is not downloaded again; every download is checked the same way.

Progress goes to stderr. stdout gets the variables for the tests, one KEY=VALUE per
line, for `>> "$GITHUB_ENV"` in CI or `export $(...)` in a shell:

    export $(python3 exes/dwi/hmc/validation/fetch_reference.py /var/tmp/hmc-ref clip gp)
    HMC_REQUIRE_REFERENCE=1 cargo test --release --locked --workspace

Patterns are fnmatch globs in which `*` also crosses `/`. Standard library only.
"""

import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.path.insert(0, str(ROOT / "scripts/lib"))
import fetch_hf_manifest

MANIFEST = HERE / "reference.manifest.json"
ATTEMPTS = 8
THREADS = 4

sha256 = fetch_hf_manifest.sha256_file
verified = fetch_hf_manifest.is_verified


def fetch(base, dest, entry):
    return fetch_hf_manifest.download_verified(
        base + entry["path"],
        os.path.join(dest, entry["path"]),
        entry,
        attempts=ATTEMPTS,
        log=fetch_hf_manifest.stderr_log,
    )


def select(manifest, names):
    try:
        return fetch_hf_manifest.select_subset(manifest, names)
    except ValueError as error:
        sys.exit(str(error))


def main(dest, names):
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    dest = os.path.abspath(dest)
    names, files = select(manifest, names)
    total = sum(e["bytes"] for e in files)
    fetch_hf_manifest.stderr_log(f"{', '.join(names)}: {len(files)} files, {total / 1e6:.1f} MB")
    fetched = fetch_hf_manifest.fetch_entries(
        manifest["base"],
        dest,
        files,
        threads=THREADS,
        attempts=ATTEMPTS,
        log=fetch_hf_manifest.stderr_log,
    )
    fetch_hf_manifest.stderr_log(f"{dest}: {fetched} downloaded, {len(files) - fetched} already verified")
    print(f"HMC_REFERENCE={dest}")
    print(f"HMC_REFERENCE_SUBSETS={','.join(names)}")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2:])
