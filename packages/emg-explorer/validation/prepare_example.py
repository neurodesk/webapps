#!/usr/bin/env python3
"""Deterministically prepare the two CC BY 4.0 real human sEMG example files for emg-explorer.

Example 1 (verbatim):
  e83df390-phe-1.csv.gz — HipBridgeEMG (Scheurer et al., 2025, Zenodo 17465228, CC BY 4.0)
  8 bilateral posterior-chain sEMG channels at 1000 Hz (BTS FREEEMG, SENIAM placement).
  Voltage unit (mV) is inferred from hardware signal scale (~0.002 mV rest, ~0.5-1.0 mV peak).

Example 2 (derived segment, CC BY 4.0 with documented modification):
  biceps-pushups-fatigue.csv.gz — derived from Pushups data.txt (Syed, 2025, Zenodo 18023374, CC BY 4.0)
  Extracts contiguous Set 4 (pushups to failure, sample indices [118+175000, 118+213999],
  39,000 samples = 39.000 s at 1000 Hz, zero dropped samples) for Channel 4 and Channel 5,
  scaling inferred Volts -> microvolts (x 1e6) and writing deterministic gzip CSV
  (filename='biceps-pushups-fatigue.csv', mtime=0, compresslevel=9).
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import io
import json
import shutil
from pathlib import Path

EXPECTED_EX1_MD5 = "3269ab0ec4451c3c8550cda347ebede6"
EXPECTED_EX1_SHA256 = "fbca95bdddf6ddabbced2c772c15f213f164edb2773361676e13292b94e785de"

EXPECTED_PUSHUPS_MD5 = "97a53ad3499f6bbfee741d1db01496a2"
EXPECTED_PUSHUPS_SHA256 = "88fc496bf4e654b3e86154d40859a9882bab4025a5f564fe6698c14a0702d3d5"

EXPECTED_EX2_GZ_SHA256 = "e5539f84e78fa60ab980a549890adc5e7ec16ca9894ae63fb09c22e70817bc06"
START_INDEX = 118
SEG_START = 175000
SEG_END = 214000


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def md5_bytes(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def prepare(src_dir: Path, out_dir: Path) -> dict[str, str]:
    out_dir.mkdir(parents=True, exist_ok=True)

    # Example 1: verbatim copy with checksum check
    ex1_src = src_dir / "e83df390-phe-1.csv.gz"
    ex1_bytes = ex1_src.read_bytes()
    if md5_bytes(ex1_bytes) != EXPECTED_EX1_MD5 or sha256_bytes(ex1_bytes) != EXPECTED_EX1_SHA256:
        raise ValueError(
            f"Example 1 checksum mismatch: md5={md5_bytes(ex1_bytes)} sha256={sha256_bytes(ex1_bytes)}"
        )
    ex1_out = out_dir / "e83df390-phe-1.csv.gz"
    if ex1_src.resolve() != ex1_out.resolve():
        shutil.copyfile(ex1_src, ex1_out)

    # Example 2: deterministic extraction from Pushups_data.txt
    src2 = src_dir / "Pushups_data.txt"
    if not src2.exists():
        src2 = src_dir / "Pushups data.txt"
    raw2 = src2.read_bytes()
    if md5_bytes(raw2) != EXPECTED_PUSHUPS_MD5 or sha256_bytes(raw2) != EXPECTED_PUSHUPS_SHA256:
        raise ValueError(
            f"Pushups source checksum mismatch: md5={md5_bytes(raw2)} sha256={sha256_bytes(raw2)}"
        )

    ch_data: dict[int, dict[int, float]] = {}
    for line in raw2.decode("utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        obj = json.loads(line)
        for ch in obj.get("data", []):
            cid = int(ch["Channel"])
            bucket = ch_data.setdefault(cid, {})
            for pt in ch["data"]:
                bucket[int(pt["index"])] = float(pt["value"])

    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(["time_s", "biceps_ch4_uV", "biceps_ch5_uV"])
    for k, i in enumerate(range(SEG_START, SEG_END)):
        idx = START_INDEX + i
        if idx not in ch_data[4] or idx not in ch_data[5]:
            raise ValueError(f"Missing sample at index {idx}")
        v4 = ch_data[4][idx] * 1e6
        v5 = ch_data[5][idx] * 1e6
        writer.writerow([f"{k / 1000:.3f}", f"{v4:.6f}", f"{v5:.6f}"])

    csv_bytes = buf.getvalue().encode("utf-8")
    csv_sha256 = sha256_bytes(csv_bytes)

    ex2_out = out_dir / "biceps-pushups-fatigue.csv.gz"
    with open(ex2_out, "wb") as f_out:
        with gzip.GzipFile(
            filename="biceps-pushups-fatigue.csv",
            mode="wb",
            fileobj=f_out,
            mtime=0,
            compresslevel=9,
        ) as gz:
            gz.write(csv_bytes)

    ex2_bytes = ex2_out.read_bytes()
    ex2_sha256 = sha256_bytes(ex2_bytes)
    if ex2_sha256 != EXPECTED_EX2_GZ_SHA256:
        raise ValueError(f"Example 2 gzip SHA-256 mismatch: got {ex2_sha256}, expected {EXPECTED_EX2_GZ_SHA256}")

    return {
        "example1_gz_sha256": EXPECTED_EX1_SHA256,
        "example1_size_bytes": str(len(ex1_bytes)),
        "example2_gz_sha256": ex2_sha256,
        "example2_csv_sha256": csv_sha256,
        "example2_size_bytes": str(len(ex2_bytes)),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare emg-explorer CC BY 4.0 example datasets.")
    parser.add_argument("--src-dir", type=Path, required=True, help="Directory with downloaded Zenodo source files")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for prepared example files")
    args = parser.parse_args()
    result = prepare(args.src_dir, args.out_dir)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
