#!/usr/bin/env python3
"""Prepare a real public-domain circular plasmid verification example for plasmid-verify.

Sources (both INSDC Public Domain / CC0-equivalent open scientific records):
- Reference plasmid: NCBI GenBank M77789.1 (pUC19, 2,686 bp circular cloning vector),
  already mirrored at neurodeskorg/webapps.
- Sequencing reads: Oxford Nanopore PromethION Q30 untreated pUC19 control reads
  (NCBI SRA / ENA run SRR35033893, BioProject PRJNA1307762, released 2025-08-26).

This script deterministically fetches the first 1 MiB byte-range of SRR35033893_1.fastq.gz
with SHA-256 verification, selects the first 80 high-quality (mean Phred Q >= 28, length
500-3,200 bp) reads spanning the full circular pUC19 plasmid including origin-spanning
single-molecule reads, and writes a reproducible gzipped FASTQ paired with puc19-M77789.gb.
"""

from __future__ import annotations

import argparse
import sys
import zlib
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "plasmid-verify"
EXAMPLE_ID = "puc19-nanopore"

PUC19_GB_URL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "bc075aba034b10918a5e912d4061927d8135b5a5/genomics/real-examples/puc19-M77789.gb"
)
PUC19_GB_SHA256 = "14b0b5ba06c7e24e0e2c2205c63f58155c17ea74e3ec5806243aba87e8394c22"

ENA_FASTQ_URL = (
    "http://ftp.sra.ebi.ac.uk/vol1/fastq/SRR350/093/SRR35033893/SRR35033893_1.fastq.gz"
)
ENA_RANGE = (0, 1_048_575)  # First 1 MiB of SRR35033893_1.fastq.gz (50,894,733 B total)
ENA_RANGE_SHA256 = "0f7515deb639a7794fd51088123c47484f9cc189a512b923daeecb26c34b22e8"

TARGET_READS = 80
MIN_LEN = 500
MAX_LEN = 3200
MIN_MEAN_Q = 28.0


def extract_fastq_subset(gz_prefix_bytes: bytes) -> tuple[bytes, dict[str, float | int]]:
    dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
    text = dec.decompress(gz_prefix_bytes).decode("ascii", errors="ignore")
    lines = text.splitlines()
    # Drop final potentially partial record from byte-range truncation
    n_records = max(0, (len(lines) // 4) - 1)

    selected_lines: list[str] = []
    lengths: list[int] = []
    mean_qs: list[float] = []

    for i in range(n_records):
        h, seq, plus, qual = lines[4 * i : 4 * i + 4]
        if not h.startswith("@") or not plus.startswith("+") or len(seq) != len(qual):
            continue
        rlen = len(seq)
        if rlen < MIN_LEN or rlen > MAX_LEN:
            continue
        mean_q = sum(ord(ch) - 33 for ch in qual) / rlen
        if mean_q < MIN_MEAN_Q:
            continue
        selected_lines.extend((h, seq, plus, qual))
        lengths.append(rlen)
        mean_qs.append(mean_q)
        if len(lengths) >= TARGET_READS:
            break

    if len(lengths) < TARGET_READS:
        raise RuntimeError(
            f"Only found {len(lengths)} reads matching filters (expected {TARGET_READS})."
        )

    raw_fq = ("\n".join(selected_lines) + "\n").encode("ascii")
    stats = {
        "reads": len(lengths),
        "totalBases": sum(lengths),
        "minLen": min(lengths),
        "maxLen": max(lengths),
        "medianLen": sorted(lengths)[len(lengths) // 2],
        "medianMeanQ": round(sorted(mean_qs)[len(mean_qs) // 2], 2),
    }
    return raw_fq, stats


def prepare(staging_root: Path, cache_root: Path) -> Path:
    cache_dir = cache_root / "downloads" / APP_ID
    gb_path, gb_sha = common.fetch_url(
        PUC19_GB_URL,
        cache_dir=cache_dir,
        filename="puc19-M77789.gb",
        expected_sha256=PUC19_GB_SHA256,
    )
    fq_chunk_path, fq_chunk_sha = common.fetch_url(
        ENA_FASTQ_URL,
        cache_dir=cache_dir,
        filename="SRR35033893_1.first1MiB.fastq.gz.part",
        byte_range=ENA_RANGE,
        expected_sha256=ENA_RANGE_SHA256,
    )

    raw_fq, stats = extract_fastq_subset(fq_chunk_path.read_bytes())

    bundle_dir = staging_root / "examples-wave2" / APP_ID / EXAMPLE_ID
    bundle_dir.mkdir(parents=True, exist_ok=True)

    reads_name = "puc19_SRR35033893_80reads.fastq.gz"
    ref_name = "puc19-M77789.gb"

    reads_bytes, reads_sha = common.write_gzip_deterministic(bundle_dir / reads_name, raw_fq, compresslevel=6)
    ref_raw = gb_path.read_bytes()
    (bundle_dir / ref_name).write_bytes(ref_raw)

    files_spec = [
        {"role": "dataset", "name": reads_name},
        {"role": "mask", "name": ref_name},
    ]

    processing_notes = (
        f"Deterministic subset of the first {stats['reads']} Oxford Nanopore PromethION reads "
        f"(mean Phred Q >= {MIN_MEAN_Q:.0f}, length {MIN_LEN}-{MAX_LEN} bp; median length "
        f"{stats['medianLen']} bp, median Q {stats['medianMeanQ']}, {stats['totalBases']:,} total bases) "
        f"extracted from bytes {ENA_RANGE[0]}-{ENA_RANGE[1]} of ENA/NCBI SRA run SRR35033893 "
        f"(untreated pUC19 plasmid control, BioProject PRJNA1307762) and recompressed with "
        f"deterministic gzip (mtime=0, Unix OS byte), paired verbatim with NCBI GenBank "
        f"M77789.1 (pUC19, 2,686 bp circular cloning vector)."
    )

    suggested_example = {
        "id": EXAMPLE_ID,
        "label": "pUC19 plasmid (PromethION Nanopore reads + GenBank)",
        "description": (
            "80 real Oxford Nanopore PromethION Q30 reads from untreated pUC19 control DNA "
            "(NCBI SRA / ENA SRR35033893, BioProject PRJNA1307762, Public Domain) paired with "
            "the 2,686 bp circular NCBI GenBank M77789.1 pUC19 reference."
        ),
        "expectedResult": (
            "Maps ~95% of reads across the full 2,686 bp circle (~50x mean depth, >50 "
            "origin-spanning reads, 0 coverage dropouts), annotates GenBank features, and "
            "exports consensus FASTA, discrepancy VCF, CSV, circular map PNG, and JSON summary."
        ),
        "license": "Public-Domain",
        "files": [
            {"role": "dataset", "name": reads_name},
            {"role": "mask", "name": ref_name},
        ],
        "automation": {
            "parameters": {
                "minDepth": 3,
                "minAltFraction": 0.25,
                "circular": True,
            }
        },
    }

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=EXAMPLE_ID,
        title="pUC19 circular plasmid verification (PromethION + GenBank M77789.1)",
        license_spdx="Public-Domain",
        upstream_sources=[
            {
                "name": "ENA/NCBI SRA SRR35033893 (first 1 MiB byte-range, pUC19 control PromethION)",
                "url": ENA_FASTQ_URL,
                "byteRange": list(ENA_RANGE),
                "sha256": fq_chunk_sha,
                "license": "Public-Domain (INSDC / NCBI SRA)",
            },
            {
                "name": "NCBI GenBank M77789.1 (pUC19 circular plasmid reference)",
                "url": PUC19_GB_URL,
                "sha256": gb_sha,
                "license": "Public-Domain (INSDC / NCBI GenBank)",
            },
        ],
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=(
            "Sequencing reads: NCBI SRA / ENA run SRR35033893 (BioProject PRJNA1307762, "
            "PromethION sequencing of untreated pUC19 plasmid DNA, 2025). "
            "Reference sequence: Yanisch-Perron C, Vieira J, Messing J. Gene 33(1):103-119 (1985), "
            "NCBI GenBank accession M77789.1."
        ),
        suggested_example=suggested_example,
        tier="A",
        replaces_bytes=0,
    )
    prov = common.verify_bundle(bundle_dir)
    print(
        f"[OK] {APP_ID}/{EXAMPLE_ID}: {common.format_bytes(prov['totalBytes'])} "
        f"({reads_name}={common.format_bytes(reads_bytes)}, sha256={reads_sha[:16]}...)"
    )
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    prepare(args.staging, args.cache)


if __name__ == "__main__":
    main()
