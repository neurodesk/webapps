#!/usr/bin/env python3
"""Fetch named subsets of the pinned sdc reference data or the sdc prior.

    python3 exes/dwi/sdc/validation/fetch_reference.py [--folder prior|grid] DEST SUBSET [SUBSET ...]

The default folder is `reference` (sdc/reference/, reference.manifest.json beside this
script). SUBSET is a name under "subsets" in that manifest, or `all`. With
`--folder prior` the manifest is prior.manifest.json and the subset is `prior` (or `all`);
with `--folder grid` it is grid.manifest.json (sdc/reference/grid-q68/).
The files go to DEST in the folder's own layout (DEST/input/..., DEST/runs/...), so DEST
can hold several subsets and later runs add to it. A file already in DEST with the
manifest's size and sha256 is not downloaded again; every download is checked the same way.

Progress goes to stderr. stdout gets the variables for the tests, one KEY=VALUE per line,
for `>> "$GITHUB_ENV"` in CI or `export $(...)` in a shell: SDC_REFERENCE and
SDC_REFERENCE_SUBSETS, SDC_PRIOR for the prior, or SDC_GRID for the grid runs.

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


def main(argv):
    folder = "reference"
    if argv[:1] == ["--folder"]:
        folder, argv = argv[1], argv[2:]
    if folder not in ("reference", "prior", "grid") or len(argv) < 2:
        sys.exit(__doc__)
    dest, names = argv[0], argv[1:]
    manifest = json.loads((HERE / f"{folder}.manifest.json").read_text(encoding="utf-8"))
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
    if folder == "prior":
        print(f"SDC_PRIOR={dest}")
    elif folder == "grid":
        print(f"SDC_GRID={dest}")
    else:
        print(f"SDC_REFERENCE={dest}")
        print(f"SDC_REFERENCE_SUBSETS={','.join(names)}")


if __name__ == "__main__":
    main(sys.argv[1:])
