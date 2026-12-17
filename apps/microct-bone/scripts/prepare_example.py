#!/usr/bin/env python3
"""Reproducibly prepare the pinned Micro-CT Bone example from Zenodo 10.5281/zenodo.11061947.

Downloads BMLPL_001_REF_17_SEG_SUB.nii (CC BY 4.0, Michael Kuczynski 2024),
verifies its SHA-256 digest, and writes a deterministically gzip-compressed
NIfTI (.nii.gz) with exact header & voxel data preserved.
"""

from __future__ import annotations

import gzip
import hashlib
import tempfile
import urllib.request
from pathlib import Path

ZENODO_URL = "https://zenodo.org/api/records/11061947/files/BMLPL_001_REF_17_SEG_SUB.nii/content"
RAW_SHA256 = "b52e275cb5e56b58393626fcaf6d81b1ae9b1fd039d20db09f38a60b0db3ff7c"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    out_dir = Path(tempfile.gettempdir()) / "microct-example-out"
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_path = out_dir / "BMLPL_001_REF_17_SEG_SUB.nii"
    if not raw_path.exists():
        urllib.request.urlretrieve(ZENODO_URL, raw_path)
    raw_bytes = raw_path.read_bytes()
    got = sha256_bytes(raw_bytes)
    if got != RAW_SHA256:
        raise RuntimeError(f"Raw Zenodo SHA-256 mismatch: {got} != {RAW_SHA256}")

    gz_path = out_dir / "bmlpl_001_trabecular_17um.nii.gz"
    with gz_path.open("wb") as f:
        with gzip.GzipFile(filename="bmlpl_001_trabecular_17um.nii", mode="wb", fileobj=f, mtime=0) as gz:
            gz.write(raw_bytes)
    gz_bytes = gz_path.read_bytes()
    print(f"Wrote {gz_path} ({len(gz_bytes)} bytes, sha256={sha256_bytes(gz_bytes)})")


if __name__ == "__main__":
    main()
