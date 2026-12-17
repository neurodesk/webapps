#!/usr/bin/env python3
"""
Reproducible builder for the two pinned CC0 real human resting-state EEG example files:
1. rest_eyesclosed_64ch.edf — University of Oslo SRM Resting-state EEG (OpenNeuro ds003775@1.2.1,
   sub-001, BioSemi 64-ch 10-10, 1024 Hz, 50 Hz mains, Eyes Closed, CC0).
   Lossless 12-second EDF slice (records 30..41, 1,589,504 bytes) preserving every channel's
   original calibration and int16 sample payloads; advances header start time by +30 s and sets
   numRecords = 12.
2. rest_healthy_32ch.bdf — UC San Diego Resting-State EEG (OpenNeuro ds002778@1.0.5,
   sub-hc1, BioSemi 24-bit BDF, 32 EEG + 8 EXG + Status, 512 Hz, 60 Hz mains, CC0).
   Lossless 16-second BDF slice (records 30..45, 1,018,368 bytes) preserving every channel's
   original calibration and 24-bit sample payloads; advances header start time by +30 s and sets
   numRecords = 16.

Usage:
    python3 apps/eeg-explorer/scripts/prepare_example.py [--out-dir <dir>]
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import tempfile
import urllib.request
from pathlib import Path

EDF_URL = (
    "https://s3.amazonaws.com/openneuro.org/ds003775/sub-001/ses-t1/eeg/"
    "sub-001_ses-t1_task-resteyesc_eeg.edf?versionId=jQh05qjO8NgD1idWh_oUuryQZrjnUon3"
)
EDF_SHA256 = "b492c3851b27cfa4106133fbee06407e8732f121c27c6867a61704379cbf3855"

BDF_URL = (
    "https://s3.amazonaws.com/openneuro.org/ds002778/sub-hc1/ses-hc/eeg/"
    "sub-hc1_ses-hc_task-rest_eeg.bdf"
)
BDF_SHA256 = "e11c5a6e901a268a2e83acf724244bed89716552e50d48cf3a6a13cc6a1a3e0e"

EXPECTED_OUTPUT = {
    "rest_eyesclosed_64ch.edf": (1589504, "f21db9e51e090b7708cdd9a3d8e130243eb48c835f66b9fd48a1aabf14adb4d4"),
    "rest_healthy_32ch.bdf": (1018368, "48e3dab5fae543e383d95e1eb590dc47c6322be1869a9de86f49fbd2652474c4"),
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch_verified(url: str, dest: Path, expected_sha256: str) -> Path:
    if not dest.exists():
        req = urllib.request.Request(url, headers={"User-Agent": "neurodesk-webapps/1.0"})
        with urllib.request.urlopen(req, timeout=120) as r:
            dest.write_bytes(r.read())
    got = sha256_file(dest)
    if got != expected_sha256:
        raise ValueError(f"Checksum mismatch for {dest.name}: expected {expected_sha256}, got {got}")
    return dest


def slice_edf_bdf(src_path: Path, dst_path: Path, start_record: int, num_records: int) -> None:
    raw = src_path.read_bytes()
    hdr = bytearray(raw[:256])
    is_bdf = hdr[0] == 0xFF and hdr[1:8] == b"BIOSEMI"
    bps = 3 if is_bdf else 2

    orig_records = int(hdr[236:244].decode("latin-1").strip())
    rec_dur = float(hdr[244:252].decode("latin-1").strip())
    ns = int(hdr[252:256].decode("latin-1").strip())
    header_bytes = 256 + ns * 256
    assert int(hdr[184:192].decode("latin-1").strip()) == header_bytes
    assert start_record + num_records <= orig_records

    sh = raw[256:header_bytes]
    nsamp_off = ns * (16 + 80 + 8 + 8 + 8 + 8 + 8 + 80)
    n_samps = [int(sh[nsamp_off + i * 8 : nsamp_off + (i + 1) * 8].decode("latin-1").strip()) for i in range(ns)]
    rec_bytes = sum(n_samps) * bps
    assert header_bytes + orig_records * rec_bytes == len(raw)

    # Advance startdate/starttime by start_record * rec_dur seconds cleanly
    d_str = hdr[168:176].decode("latin-1").strip()
    t_str = hdr[176:184].decode("latin-1").strip()
    dd, mm, yy = [int(p) for p in d_str.split(".")]
    hh, mi, ss = [int(p) for p in t_str.split(".")]
    year = (1900 + yy) if yy >= 85 else (2000 + yy)
    dt = datetime.datetime(year, mm, dd, hh, mi, ss) + datetime.timedelta(seconds=round(start_record * rec_dur))
    hdr[168:176] = dt.strftime("%d.%m.%y").encode("latin-1")
    hdr[176:184] = dt.strftime("%H.%M.%S").encode("latin-1")
    hdr[236:244] = f"{num_records:<8d}".encode("latin-1")

    payload_start = header_bytes + start_record * rec_bytes
    payload_end = payload_start + num_records * rec_bytes
    out_bytes = bytes(hdr) + sh + raw[payload_start:payload_end]
    dst_path.write_bytes(out_bytes)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path(tempfile.gettempdir()) / "eeg-explorer-example-build",
        help="Output directory (defaults to $TMPDIR/eeg-explorer-example-build).",
    )
    args = parser.parse_args()
    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    cache = Path(tempfile.gettempdir()) / "eeg-explorer-src-cache"
    cache.mkdir(parents=True, exist_ok=True)

    edf_src = fetch_verified(EDF_URL, cache / "ds003775_sub001_v121.edf", EDF_SHA256)
    bdf_src = fetch_verified(BDF_URL, cache / "ds002778_subhc1_v105.bdf", BDF_SHA256)

    edf_out = out_dir / "rest_eyesclosed_64ch.edf"
    bdf_out = out_dir / "rest_healthy_32ch.bdf"
    slice_edf_bdf(edf_src, edf_out, start_record=30, num_records=12)
    slice_edf_bdf(bdf_src, bdf_out, start_record=30, num_records=16)

    for p in (edf_out, bdf_out):
        size = p.stat().st_size
        digest = sha256_file(p)
        exp_size, exp_sha = EXPECTED_OUTPUT[p.name]
        assert size == exp_size, f"{p.name} size {size} != {exp_size}"
        if exp_sha is not None and digest != exp_sha:
            raise ValueError(f"Output SHA-256 mismatch for {p.name}: expected {exp_sha}, got {digest}")
        print(f"{p.name}: {size} bytes, sha256={digest}")


if __name__ == "__main__":
    main()
