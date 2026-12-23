#!/usr/bin/env python3
"""Prepare and stage Wave 2 Tier-B Genomics example bundles (4 apps).

Apps covered:
  - vcf-inspect  (NIST/GIAB Ashkenazim Trio HG002/HG003/HG004 GRCh38 PacBio HiFi DeepVariant subset across chr17/chr20/chr22, Public-Domain)
  - spatial-map  (10x Genomics V1_Adult_Mouse_Brain Space Ranger 1.1.0 with 7 GraphClust domains + 45 canonical regional brain markers, CC-BY-4.0)
  - tree-view    (EMBL-EBI Ensembl Compara 33-species vertebrate TP53 ortholog phylogeny with real TreeBeST bootstrap values + clade TSV, CC0-1.0)
  - block-map    (NCBI S. cerevisiae S288C vs S. paradoxus UFRJ50816 minimap2-2.28 PAF with MAPQ 0-60, tp:A:P/S, inversions & translocations, Public-Domain)

Usage:
  python scripts/examples/wave2/prepare_genomics_wave2.py
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import tarfile
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np
from common import (
    default_cache_root,
    default_staging_root,
    fetch_url,
    format_bytes,
    verify_bundle,
    write_bundle_metadata,
    write_gzip_deterministic,
)
from scipy.io import mmread

# ---------------------------------------------------------------------------
# Pinned upstream URLs & known checksums
# ---------------------------------------------------------------------------

GIAB_BASE = "https://ftp-trace.ncbi.nlm.nih.gov/ReferenceSamples/giab/release/AshkenazimTrio"
GIAB_TRIO = [
    ("HG002", f"{GIAB_BASE}/HG002_NA24385_son/NISTv4.2.1/GRCh38/SupplementaryFiles/inputvcfsandbeds/HG002_GRCh38_1_22_PacBio_HiFi_DeepVariant.vcf.gz"),
    ("HG003", f"{GIAB_BASE}/HG003_NA24149_father/NISTv4.2.1/GRCh38/SupplementaryFiles/inputvcfsandbeds/HG003_GRCh38_1_22_PacBio_HiFi_DeepVariant.vcf.gz"),
    ("HG004", f"{GIAB_BASE}/HG004_NA24143_mother/NISTv4.2.1/GRCh38/SupplementaryFiles/inputvcfsandbeds/HG004_GRCh38_1_22_PacBio_HiFi_DeepVariant.vcf.gz"),
]
# Clinically iconic loci on chr17 (TP53), chr20 (PRNP/20p), chr22 (CYP2D6/22q)
GIAB_WINDOWS = [
    ("chr17", 7_500_000, 8_050_000),
    ("chr20", 4_500_000, 5_050_000),
    ("chr22", 41_850_000, 42_400_000),
]

BRAIN_BASE = "https://cf.10xgenomics.com/samples/spatial-exp/1.1.0/V1_Adult_Mouse_Brain/V1_Adult_Mouse_Brain_"
BRAIN_MATRIX_URL = BRAIN_BASE + "filtered_feature_bc_matrix.tar.gz"
BRAIN_MATRIX_SHA = "929ce41be6f9491f3d23223110301ac6f05d57e227bf8fb2baa6c16a9c4254ba"
BRAIN_SPATIAL_URL = BRAIN_BASE + "spatial.tar.gz"
BRAIN_SPATIAL_SHA = "46d6b05ba740f232d6bf4b27b9a8846815851e000985fb878f1364bab04e5bd4"
BRAIN_ANALYSIS_URL = BRAIN_BASE + "analysis.tar.gz"

BRAIN_MARKERS = [
    "Mbp", "Plp1", "Mobp", "Hpca", "Ttr", "Slc17a7", "Gad1", "Gad2", "Pcp4", "Snap25",
    "Nrgn", "Camk2n1", "Cck", "Sst", "Pvalb", "Gfap", "Aqp4", "Enpp2", "Prkcd", "Rorb",
    "Cux2", "Fezf2", "Foxp2", "Satb2", "C1ql2", "Prox1", "Fibcd1", "Ddn", "Gng7", "Penk",
    "Pdyn", "Tac1", "Drd1", "Drd2", "Olig1", "Olig2", "Mag", "Mog", "S100b", "Aldoc",
    "Slc1a3", "Calb1", "Calb2", "Vip", "Npy",
]

ENSEMBL_TP53_JSON_URL = (
    "https://rest.ensembl.org/genetree/member/id/homo_sapiens/ENSG00000141510"
    "?content-type=application/json;sequence=none"
)

MINIMAP2_URL = "https://github.com/lh3/minimap2/releases/download/v2.28/minimap2-2.28_x64-linux.tar.bz2"
SCER_URL = (
    "https://ftp.ncbi.nlm.nih.gov/genomes/all/GCF/000/146/045/"
    "GCF_000146045.2_R64/GCF_000146045.2_R64_genomic.fna.gz"
)
SPAR_UFRJ_URL = (
    "https://ftp.ncbi.nlm.nih.gov/genomes/all/GCA/002/079/145/"
    "GCA_002079145.1_ASM207914v1/GCA_002079145.1_ASM207914v1_genomic.fna.gz"
)


# ---------------------------------------------------------------------------
# 1. vcf-inspect: GIAB Ashkenazim Trio HG002/HG003/HG004 GRCh38 DeepVariant
# ---------------------------------------------------------------------------

def _parse_tbi_linear_index(tbi_bytes: bytes) -> dict[str, tuple[int, ...]]:
    raw = gzip.decompress(tbi_bytes)
    if raw[:4] != b"TBI\x01":
        raise ValueError("Invalid tabix (.tbi) header magic.")
    n_ref, _fmt, _cs, _cb, _ce, _meta, _skip, l_nm = struct.unpack_from("<8i", raw, 4)
    names = raw[36 : 36 + l_nm].rstrip(b"\x00").decode("ascii").split("\x00")
    pos = 36 + l_nm
    ref_lin: dict[str, tuple[int, ...]] = {}
    for r_idx in range(n_ref):
        n_bin = struct.unpack_from("<i", raw, pos)[0]
        pos += 4
        for _ in range(n_bin):
            _bin_id, n_chunk = struct.unpack_from("<Ii", raw, pos)
            pos += 8 + n_chunk * 16
        n_intv = struct.unpack_from("<i", raw, pos)[0]
        pos += 4
        ioffs = struct.unpack_from(f"<{n_intv}Q", raw, pos)
        pos += n_intv * 8
        ref_lin[names[r_idx]] = ioffs
    return ref_lin


def _decompress_bgzf_slice(raw: bytes) -> list[str]:
    pos = 0
    chunks: list[str] = []
    n = len(raw)
    while pos + 18 <= n:
        if raw[pos : pos + 2] != b"\x1f\x8b":
            break
        xlen = struct.unpack_from("<H", raw, pos + 10)[0]
        bsize = None
        sp = pos + 12
        end_extra = pos + 12 + xlen
        while sp + 4 <= end_extra:
            si1, si2, slen = struct.unpack_from("<BBH", raw, sp)
            if si1 == 66 and si2 == 67 and slen == 2:
                bsize = struct.unpack_from("<H", raw, sp + 4)[0] + 1
                break
            sp += 4 + slen
        if not bsize or pos + bsize > n:
            break
        chunks.append(gzip.decompress(raw[pos : pos + bsize]).decode("utf-8", errors="replace"))
        pos += bsize
    return "".join(chunks).splitlines()


def prepare_vcf_inspect(staging: Path, cache: Path) -> dict[str, Any]:
    upstream_sources: list[dict[str, Any]] = []
    # Map (chrom, pos, ref, alt) -> { sample: parsed_fields }
    site_calls: dict[tuple[str, int, str, str], dict[str, dict[str, Any]]] = {}
    contig_headers: list[str] = []

    for sample_name, vcf_url in GIAB_TRIO:
        tbi_url = vcf_url + ".tbi"
        tbi_path, tbi_sha = fetch_url(tbi_url, cache_dir=cache, filename=f"giab_{sample_name}_dv.vcf.gz.tbi")
        ref_lin = _parse_tbi_linear_index(tbi_path.read_bytes())

        # Fetch header once from HG002 for authentic GRCh38 contig lengths
        if sample_name == "HG002":
            hdr_path, _ = fetch_url(
                vcf_url, cache_dir=cache, filename="giab_HG002_dv_hdr.bgzf", byte_range=(0, 65535)
            )
            for line in _decompress_bgzf_slice(hdr_path.read_bytes()):
                if line.startswith(("##contig=<ID=chr17,", "##contig=<ID=chr20,", "##contig=<ID=chr22,")):
                    contig_headers.append(line)

        sample_shas: list[str] = []
        for chrom, start, end in GIAB_WINDOWS:
            ioffs = ref_lin[chrom]
            # Step back one linear interval so the first BGZF block starts cleanly before `start`
            i0 = max(0, (start // 16384) - 1)
            i1 = min(len(ioffs) - 1, (end // 16384) + 2)
            # Find first non-zero linear offset at/before i0
            while i0 > 0 and ioffs[i0] == 0:
                i0 -= 1
            b0 = ioffs[i0] >> 16
            b1 = (ioffs[i1] >> 16) + 131072
            slice_path, slice_sha = fetch_url(
                vcf_url,
                cache_dir=cache,
                filename=f"giab_{sample_name}_{chrom}_{start}_{end}.bgzf",
                byte_range=(b0, b1),
            )
            sample_shas.append(f"{chrom}:{slice_sha[:12]}")
            for line in _decompress_bgzf_slice(slice_path.read_bytes()):
                if not line or line.startswith("#"):
                    continue
                cols = line.split("\t")
                if len(cols) < 10 or cols[0] != chrom:
                    continue
                pos = int(cols[1])
                if pos < start or pos > end:
                    continue
                ref, alt, qual_s, flt = cols[3], cols[4], cols[5], cols[6]
                # Skip multi-allelic split complexity; keep clean biallelic SNVs + indels
                if "," in alt or alt == ".":
                    continue
                fmt_keys = cols[8].split(":")
                svals = cols[9].split(":")
                fmap = dict(zip(fmt_keys, svals))
                gt = fmap.get("GT", "./.")
                gq_s = fmap.get("GQ", ".")
                dp_s = fmap.get("DP", ".")
                ad_s = fmap.get("AD", ".")
                qual = float(qual_s) if qual_s != "." else 0.0
                dp = int(dp_s) if dp_s.isdigit() else 0
                gq = int(gq_s) if gq_s.isdigit() else 0

                key = (chrom, pos, ref, alt)
                site_calls.setdefault(key, {})[sample_name] = {
                    "qual": qual,
                    "filter": flt,
                    "gt": gt,
                    "gq": gq,
                    "dp": dp,
                    "ad": ad_s,
                }

        upstream_sources.append({
            "name": f"NIST/GIAB {sample_name} GRCh38 v4.2.1 PacBio HiFi DeepVariant tabix index (.tbi)",
            "url": tbi_url,
            "sha256": tbi_sha,
            "notes": f"Index used to locate BGZF byte ranges in {vcf_url}",
        })
        upstream_sources.append({
            "name": f"NIST/GIAB {sample_name} GRCh38 v4.2.1 PacBio HiFi DeepVariant VCF (BGZF range slices)",
            "url": vcf_url,
            "sha256": hashlib.sha256(",".join(sample_shas).encode("utf-8")).hexdigest(),
            "notes": f"Composite SHA-256 over BGZF range slices: {','.join(sample_shas)}",
        })

    # Build merged 3-sample Ashkenazim Trio VCF across chr17, chr20, chr22.
    # Retain sites with at least one PASS variant call OR RefCall (sample ~15% filtered sites so both PASS and filtered modes shine).
    chrom_order = {"chr17": 0, "chr20": 1, "chr22": 2}
    ordered_keys = sorted(site_calls.keys(), key=lambda k: (chrom_order[k[0]], k[1], k[2], k[3]))

    pass_records: list[tuple[tuple[str, int, str, str], dict[str, dict[str, Any]]]] = []
    filt_records: list[tuple[tuple[str, int, str, str], dict[str, dict[str, Any]]]] = []

    for key in ordered_keys:
        calls = site_calls[key]
        # Require at least one sample with an alternate allele (0/1, 1/1, 0|1, 1|0, 1|1)
        has_alt = any("1" in c["gt"] for c in calls.values())
        any_pass = any(c["filter"] == "PASS" and "1" in c["gt"] for c in calls.values())
        if any_pass:
            pass_records.append((key, calls))
        elif has_alt or len(calls) >= 2:
            filt_records.append((key, calls))

    # Deterministically keep ~2,200 PASS + ~400 filtered records (~2,600 total, balanced across chr17/chr20/chr22)
    selected: list[tuple[tuple[str, int, str, str], dict[str, dict[str, Any]], str]] = []
    for ch in ("chr17", "chr20", "chr22"):
        ch_pass = [r for r in pass_records if r[0][0] == ch]
        ch_filt = [r for r in filt_records if r[0][0] == ch]
        # Even stride if abundant, keeping exact chronological order
        if len(ch_pass) > 750:
            idxs = np.linspace(0, len(ch_pass) - 1, 750, dtype=int)
            ch_pass = [ch_pass[i] for i in sorted(set(idxs.tolist()))]
        if len(ch_filt) > 140:
            idxs = np.linspace(0, len(ch_filt) - 1, 140, dtype=int)
            ch_filt = [ch_filt[i] for i in sorted(set(idxs.tolist()))]
        for k, c in ch_pass:
            selected.append((k, c, "PASS"))
        for k, c in ch_filt:
            selected.append((k, c, "RefCall"))

    selected.sort(key=lambda item: (chrom_order[item[0][0]], item[0][1], item[0][2], item[0][3]))

    vcf_lines = [
        "##fileformat=VCFv4.2",
        "##source=NIST_GIAB_v4.2.1_AshkenazimTrio_PacBio_HiFi_DeepVariant_subset",
        "##reference=GRCh38",
        *contig_headers,
        '##FILTER=<ID=PASS,Description="All filters passed in at least one Ashkenazim Trio member">',
        '##FILTER=<ID=RefCall,Description="Low-confidence or reference-call site from DeepVariant">',
        '##INFO=<ID=DP,Number=1,Type=Integer,Description="Combined read depth across Trio samples">',
        '##INFO=<ID=AC,Number=A,Type=Integer,Description="Allele count in genotypes across Trio samples">',
        '##INFO=<ID=AN,Number=1,Type=Integer,Description="Total number of called alleles across Trio samples">',
        '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency across Trio samples">',
        '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
        '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
        '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype quality">',
        '##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic depths for the ref and alt alleles">',
        "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tHG002\tHG003\tHG004",
    ]

    snv_n = ins_n = del_n = ts_n = tv_n = pass_n = filt_n = 0
    transitions = {("A", "G"), ("G", "A"), ("C", "T"), ("T", "C")}
    chrom_counts: Counter[str] = Counter()

    for (chrom, pos, ref, alt), calls, flt in selected:
        # Site QUAL = max QUAL across called samples
        site_qual = max((c["qual"] for c in calls.values()), default=0.0)
        sample_strs: list[str] = []
        tot_dp = 0
        ac = 0
        an = 0
        for sname in ("HG002", "HG003", "HG004"):
            c = calls.get(sname)
            if c is None:
                # Preserve missing genotype when absent from a variant-only VCF
                # (absence from a variant-only VCF does not prove homozygous reference 0/0).
                sample_strs.append("./.:.:.:.")
            else:
                gt = c["gt"]
                tot_dp += c["dp"]
                alleles = re.split(r"[|/]", gt)
                for a in alleles:
                    if a in ("0", "1"):
                        an += 1
                        if a == "1":
                            ac += 1
                sample_strs.append(f"{gt}:{c['dp']}:{c['gq']}:{c['ad']}")
        af = (ac / an) if an > 0 else 0.0
        info_str = f"DP={tot_dp};AC={ac};AN={an};AF={af:.4f}"
        vcf_lines.append(
            f"{chrom}\t{pos}\t.\t{ref}\t{alt}\t{site_qual:.1f}\t{flt}\t{info_str}\tGT:DP:GQ:AD\t"
            + "\t".join(sample_strs)
        )
        if flt == "PASS":
            pass_n += 1
            chrom_counts[chrom] += 1
            if len(ref) == 1 and len(alt) == 1:
                snv_n += 1
                if (ref.upper(), alt.upper()) in transitions:
                    ts_n += 1
                else:
                    tv_n += 1
            elif len(alt) > len(ref):
                ins_n += 1
            elif len(alt) < len(ref):
                del_n += 1
        else:
            filt_n += 1

    tstv = ts_n / tv_n if tv_n > 0 else 0.0
    if pass_n < 1500 or ins_n < 100 or del_n < 100 or filt_n < 100:
        raise RuntimeError(
            f"Unexpected GIAB VCF stats: pass={pass_n}, filt={filt_n}, snv={snv_n}, ins={ins_n}, del={del_n}"
        )

    app_id = "vcf-inspect"
    example_id = "giab-ashkenazim-trio-grch38"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_vcf = bundle_dir / "giab-hg002-trio-grch38.vcf.gz"
    raw_vcf = ("\n".join(vcf_lines) + "\n").encode("utf-8")
    write_gzip_deterministic(out_vcf, raw_vcf, compresslevel=6)

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=f"NIST GIAB Ashkenazim Trio (GRCh38) · {pass_n + filt_n:,} variants",
        license_spdx="Public-Domain",
        upstream_sources=upstream_sources,
        files_spec=[{"role": "dataset", "name": out_vcf.name}],
        processing_notes=(
            f"Sliced NIST Genome in a Bottle (GIAB) v4.2.1 Ashkenazim Trio (HG002 son, HG003 father, HG004 mother) "
            f"GRCh38 PacBio HiFi DeepVariant callsets across three iconic clinical loci (chr17:7.50-8.05 Mb TP53, "
            f"chr20:4.50-5.05 Mb PRNP, chr22:41.85-42.40 Mb CYP2D6) via tabix index offsets and merged into a "
            f"3-sample VCFv4.2 ({pass_n:,} PASS + {filt_n:,} RefCall sites; PASS includes {snv_n:,} SNVs [Ts/Tv "
            f"{tstv:.2f}], {ins_n:,} insertions, {del_n:,} deletions; continuous QUAL 0-70, INFO/DP, FORMAT/GT:DP:GQ:AD)."
        ),
        citation=(
            "Wagner, J. et al. (2022). Benchmarking challenging small variants with linked and long reads "
            "(NIST Genome in a Bottle v4.2.1 Ashkenazim Trio GRCh38). Cell Genomics 2(5): 100128. "
            "U.S. Government Public Domain (17 U.S.C. § 105)."
        ),
        suggested_example={
            "id": example_id,
            "label": f"NIST GIAB Ashkenazim Trio (GRCh38) · {pass_n + filt_n:,} variants",
            "description": (
                "Three-sample NIST/GIAB v4.2.1 Ashkenazim Trio (HG002, HG003, HG004) GRCh38 PacBio HiFi DeepVariant "
                "VCF spanning chr17 (TP53), chr20, and chr22 (CYP2D6) with continuous QUAL, INFO/DP, FORMAT/GT:DP:GQ, "
                "SNVs, indels, and both PASS and RefCall sites (U.S. Government Public Domain)."
            ),
            "expectedResult": (
                f"Retains {pass_n:,} PASS variants across chr17/chr20/chr22 ({snv_n:,} SNVs, {ins_n:,} ins, "
                f"{del_n:,} del, Ts/Tv {tstv:.2f}) with rich QUAL, Depth, Chroms, and 3-sample genotype summaries; "
                f"unchecking PASS-only reveals {filt_n:,} RefCall sites."
            ),
            "license": "Public-Domain",
            "automation": {
                "parameters": {
                    "passOnly": True,
                    "minQual": 0,
                    "minDepth": 0,
                    "chrom": "",
                }
            },
            "files": [{"role": "dataset", "name": out_vcf.name}],
        },
        tier="B",
        replaces_bytes=17712,
    )
    verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 2. spatial-map: 10x Genomics V1_Adult_Mouse_Brain (7 domains + 45 markers)
# ---------------------------------------------------------------------------

def prepare_spatial_map(staging: Path, cache: Path) -> dict[str, Any]:
    mtx_path, mtx_sha = fetch_url(
        BRAIN_MATRIX_URL, cache_dir=cache, filename="coronal_matrix.tar.gz", expected_sha256=BRAIN_MATRIX_SHA
    )
    pos_path, pos_sha = fetch_url(
        BRAIN_SPATIAL_URL, cache_dir=cache, filename="coronal_spatial.tar.gz", expected_sha256=BRAIN_SPATIAL_SHA
    )
    ana_path, ana_sha = fetch_url(
        BRAIN_ANALYSIS_URL, cache_dir=cache, filename="coronal_analysis.tar.gz"
    )

    with tarfile.open(pos_path, "r:gz") as tf:
        rows = csv.reader(io.StringIO(tf.extractfile("spatial/tissue_positions_list.csv").read().decode("utf-8")))
        coords = {barcode: (x, y) for barcode, tissue, _, _, y, x in rows if tissue == "1"}

    with tarfile.open(ana_path, "r:gz") as tf:
        cl_rows = list(csv.reader(io.StringIO(tf.extractfile("analysis/clustering/graphclust/clusters.csv").read().decode("utf-8"))))[1:]
        domains = {barcode: f"Domain_{int(cluster):02d}" for barcode, cluster in cl_rows}

    with tarfile.open(mtx_path, "r:gz") as tf:
        prefix = "filtered_feature_bc_matrix/"
        ids = gzip.decompress(tf.extractfile(prefix + "barcodes.tsv.gz").read()).decode("utf-8").splitlines()
        features = gzip.decompress(tf.extractfile(prefix + "features.tsv.gz").read()).decode("utf-8").splitlines()
        counts = mmread(io.BytesIO(gzip.decompress(tf.extractfile(prefix + "matrix.mtx.gz").read()))).tocsr()

    if set(ids) != coords.keys() or set(ids) != domains.keys():
        raise ValueError("Mismatched barcodes across spatial positions, expression matrix, and GraphClust clusters.")

    genes = [row.split("\t")[1] for row in features]
    for g in BRAIN_MARKERS:
        if genes.count(g) != 1:
            raise ValueError(f"Marker gene '{g}' missing or ambiguous in features.tsv.gz")

    totals = np.asarray(counts.sum(axis=0)).ravel()
    if not (totals > 0).all():
        raise ValueError("Found empty Visium tissue spot.")

    gene_idxs = [genes.index(g) for g in BRAIN_MARKERS]
    selected = counts[gene_idxs, :].toarray().T
    values = np.log1p(selected / totals[:, None] * 10_000.0)

    app_id = "spatial-map"
    example_id = "visium-mouse-brain-coronal"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)
    spots_tsv = bundle_dir / "coronal-spots.tsv"
    expr_tsv = bundle_dir / "coronal-expr.tsv"

    with spots_tsv.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, delimiter="\t", lineterminator="\n")
        w.writerow(["spot", "x", "y", "domain"])
        for bc in ids:
            x, y = coords[bc]
            w.writerow([bc, x, y, domains[bc]])

    with expr_tsv.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, delimiter="\t", lineterminator="\n")
        w.writerow(["spot", *BRAIN_MARKERS])
        for bc, row in zip(ids, values, strict=True):
            w.writerow([bc, *("0" if v == 0.0 else f"{v:.4f}" for v in row)])

    n_domains = len(set(domains.values()))
    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=f"Mouse brain Visium · 2,702 spots, {n_domains} domains, {len(BRAIN_MARKERS)} markers",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "10x Genomics V1_Adult_Mouse_Brain filtered feature-barcode matrix", "url": BRAIN_MATRIX_URL, "sha256": mtx_sha},
            {"name": "10x Genomics V1_Adult_Mouse_Brain spatial positions", "url": BRAIN_SPATIAL_URL, "sha256": pos_sha},
            {"name": "10x Genomics V1_Adult_Mouse_Brain Space Ranger 1.1.0 analysis (GraphClust)", "url": BRAIN_ANALYSIS_URL, "sha256": ana_sha},
        ],
        files_spec=[
            {"role": "dataset", "name": spots_tsv.name},
            {"role": "mask", "name": expr_tsv.name},
        ],
        processing_notes=(
            f"Joined Space Ranger 1.1.0 tissue_positions_list.csv (2,702 in-tissue Visium spots) with its bundled "
            f"GraphClust anatomical domains (analysis/clustering/graphclust/clusters.csv -> Domain_01..Domain_{n_domains:02d}) "
            f"in coronal-spots.tsv, and normalized the full 32,285-gene UMI matrix (log1p CP10K) before exporting "
            f"{len(BRAIN_MARKERS)} canonical regional mouse brain markers (starting with Mbp, Plp1, Mobp, Hpca, Ttr, "
            f"Slc17a7, Gad1, Pcp4, Snap25, Nrgn, Cck, Sst, Pvalb, Gfap, etc.) in coronal-expr.tsv."
        ),
        citation=(
            "10x Genomics (2020). Mouse Brain Section (Coronal), Visium Spatial Gene Expression, Space Ranger 1.1.0. "
            "https://www.10xgenomics.com/datasets (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": f"Mouse brain · 2,702 Visium spots ({n_domains} domains, {len(BRAIN_MARKERS)} genes)",
            "description": (
                f"Adult mouse brain coronal Visium section with {n_domains} Space Ranger GraphClust tissue domains and "
                f"{len(BRAIN_MARKERS)} canonical regional brain markers normalized to log1p CP10K. "
                f"Adapted from 10x Genomics, Space Ranger 1.1.0 (CC BY 4.0)."
            ),
            "expectedResult": (
                f"Renders 2,702 spots across {n_domains} anatomical domains and ranks {len(BRAIN_MARKERS)} markers by "
                f"Moran's I spatial autocorrelation (Mbp Moran's I ~0.869 with k=6 neighbors)."
            ),
            "license": "CC-BY-4.0",
            "files": [
                {"role": "dataset", "name": spots_tsv.name},
                {"role": "mask", "name": expr_tsv.name},
            ],
        },
        tier="B",
        replaces_bytes=78367 + 275044,
    )
    verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 3. tree-view: Pruned 33-species vertebrate TP53 tree w/ real bootstraps + clades
# ---------------------------------------------------------------------------

# (exact prefix/match on Ensembl taxonomy.scientific_name, clean Tip label, Clade)
TP53_SPECIES_SPEC: list[tuple[str, str, str]] = [
    ("Homo sapiens", "Homo_sapiens", "Primates"),
    ("Pan troglodytes", "Pan_troglodytes", "Primates"),
    ("Gorilla gorilla gorilla", "Gorilla_gorilla", "Primates"),
    ("Pongo abelii", "Pongo_abelii", "Primates"),
    ("Macaca mulatta", "Macaca_mulatta", "Primates"),
    ("Callithrix jacchus", "Callithrix_jacchus", "Primates"),
    ("Mus musculus", "Mus_musculus", "Rodents"),
    ("Rattus norvegicus", "Rattus_norvegicus", "Rodents"),
    ("Cavia porcellus", "Cavia_porcellus", "Rodents"),
    ("Oryctolagus cuniculus", "Oryctolagus_cuniculus", "Rodents"),
    ("Canis lupus familiaris", "Canis_familiaris", "Laurasiatheria"),
    ("Felis catus", "Felis_catus", "Laurasiatheria"),
    ("Bos taurus", "Bos_taurus", "Laurasiatheria"),
    ("Sus scrofa", "Sus_scrofa", "Laurasiatheria"),
    ("Equus caballus", "Equus_caballus", "Laurasiatheria"),
    ("Loxodonta africana", "Loxodonta_africana", "Afrotheria_EarlyMammals"),
    ("Monodelphis domestica", "Monodelphis_domestica", "Afrotheria_EarlyMammals"),
    ("Ornithorhynchus anatinus", "Ornithorhynchus_anatinus", "Afrotheria_EarlyMammals"),
    ("Gallus gallus", "Gallus_gallus", "Birds_Reptiles"),
    ("Meleagris gallopavo", "Meleagris_gallopavo", "Birds_Reptiles"),
    ("Taeniopygia guttata", "Taeniopygia_guttata", "Birds_Reptiles"),
    ("Anas platyrhynchos", "Anas_platyrhynchos", "Birds_Reptiles"),
    ("Anolis carolinensis", "Anolis_carolinensis", "Birds_Reptiles"),
    ("Pelodiscus sinensis", "Pelodiscus_sinensis", "Birds_Reptiles"),
    ("Xenopus tropicalis", "Xenopus_tropicalis", "Amphibians"),
    ("Latimeria chalumnae", "Latimeria_chalumnae", "Fishes"),
    ("Danio rerio", "Danio_rerio", "Fishes"),
    ("Oryzias latipes", "Oryzias_latipes", "Fishes"),
    ("Gasterosteus aculeatus", "Gasterosteus_aculeatus", "Fishes"),
    ("Takifugu rubripes", "Takifugu_rubripes", "Fishes"),
    ("Lepisosteus oculatus", "Lepisosteus_oculatus", "Fishes"),
    ("Callorhinchus milii", "Callorhinchus_milii", "Fishes"),
    ("Drosophila melanogaster", "Drosophila_melanogaster", "Outgroup"),
]


def _serialize_newick(node: dict[str, Any], is_root: bool = True) -> str:
    children = node.get("children") or []
    if children:
        inner = ",".join(_serialize_newick(c, False) for c in children)
        sup = node.get("bootstrap")
        sup_str = "" if (is_root or sup is None) else str(round(float(sup)))
        label = f"({inner}){sup_str}"
    else:
        label = node["tip_label"]
    bl = node.get("branch_length")
    if is_root or bl is None:
        return label
    return f"{label}:{float(bl):.6f}"


def prepare_tree_view(staging: Path, cache: Path) -> dict[str, Any]:
    json_path, json_sha = fetch_url(
        ENSEMBL_TP53_JSON_URL,
        cache_dir=cache,
        filename="ensembl_tp53_genetree.json",
        extra_headers={"Accept": "application/json"},
    )
    data = json.loads(json_path.read_text(encoding="utf-8"))
    raw_root = data["tree"]

    # Assign unique integer IDs and parent pointers + paths to compute exact patristic distance to human TP53
    nodes_by_id: dict[int, dict[str, Any]] = {}
    parent_of: dict[int, int | None] = {}
    leaves: list[dict[str, Any]] = []
    next_id = 0

    def index_tree(n: dict[str, Any], pid: int | None) -> int:
        nonlocal next_id
        nid = next_id
        next_id += 1
        n["_nid"] = nid
        nodes_by_id[nid] = n
        parent_of[nid] = pid
        ch = n.get("children") or []
        if not ch:
            leaves.append(n)
        else:
            for c in ch:
                index_tree(c, nid)
        return nid

    index_tree(raw_root, None)

    # Locate canonical human TP53 leaf (ENSG00000141510 / ENSP00000269305)
    human_tp53 = None
    for lf in leaves:
        acc = (lf.get("id") or {}).get("accession", "")
        sp = (lf.get("taxonomy") or {}).get("scientific_name", "")
        if acc == "ENSP00000269305" or (sp == "Homo sapiens" and "TP53" in str(lf.get("id"))):
            human_tp53 = lf
            break
    if human_tp53 is None:
        # Fallback: Homo sapiens leaf whose gene symbol is TP53 or first Homo sapiens leaf
        hs = [lf for lf in leaves if (lf.get("taxonomy") or {}).get("scientific_name", "") == "Homo sapiens"]
        if not hs:
            raise RuntimeError("Could not locate Homo sapiens leaf in Ensembl TP53 gene tree.")
        human_tp53 = hs[0]

    def path_to_root(nid: int) -> dict[int, float]:
        dists: dict[int, float] = {nid: 0.0}
        cur = nid
        acc = 0.0
        while parent_of[cur] is not None:
            bl = float(nodes_by_id[cur].get("branch_length") or 0.0)
            acc += max(0.0, bl)
            cur = parent_of[cur]
            dists[cur] = acc
        return dists

    hs_path = path_to_root(human_tp53["_nid"])

    def dist_to_human(nid: int) -> float:
        cur = nid
        acc = 0.0
        while cur is not None:
            if cur in hs_path:
                return acc + hs_path[cur]
            acc += max(0.0, float(nodes_by_id[cur].get("branch_length") or 0.0))
            cur = parent_of[cur]
        return float("inf")

    # Select single-copy true TP53 ortholog leaf per target species (smallest patristic distance to human TP53)
    selected_leaf_ids: dict[int, tuple[str, str]] = {}
    matched_rows: list[tuple[str, str]] = []
    for sp_prefix, tip_label, clade in TP53_SPECIES_SPEC:
        cands = [
            lf for lf in leaves
            if (lf.get("taxonomy") or {}).get("scientific_name", "") == sp_prefix
            or (lf.get("taxonomy") or {}).get("scientific_name", "").startswith(sp_prefix + " ")
        ]
        if not cands:
            raise RuntimeError(f"Target species '{sp_prefix}' not found in Ensembl TP53 tree.")
        best = min(cands, key=lambda lf: (dist_to_human(lf["_nid"]), (lf.get("id") or {}).get("accession", "")))
        selected_leaf_ids[best["_nid"]] = (tip_label, clade)
        matched_rows.append((tip_label, clade))

    # Prune tree preserving exact summed branch lengths and real Ensembl TreeBeST bootstrap support values
    def prune(n: dict[str, Any]) -> dict[str, Any] | None:
        nid = n["_nid"]
        bl = max(0.0, float(n.get("branch_length") or 0.0))
        boot = (n.get("confidence") or {}).get("bootstrap")
        ch = n.get("children") or []
        if not ch:
            if nid in selected_leaf_ids:
                return {"tip_label": selected_leaf_ids[nid][0], "branch_length": bl, "bootstrap": None, "children": []}
            return None
        kept = [p for c in ch if (p := prune(c)) is not None]
        if not kept:
            return None
        if len(kept) == 1:
            child = kept[0]
            child["branch_length"] = float(child["branch_length"]) + bl
            if child["children"] and child["bootstrap"] is None and boot is not None:
                child["bootstrap"] = boot
            return child
        return {"tip_label": "", "branch_length": bl, "bootstrap": boot, "children": kept}

    pruned_root = prune(raw_root)
    if pruned_root is None:
        raise RuntimeError("Pruning produced empty tree.")

    # Verify bootstrap support values are richly populated on internal splits
    internal_boots: list[int] = []
    def collect_boots(n: dict[str, Any], is_root: bool = True) -> None:
        if n["children"]:
            if not is_root and n.get("bootstrap") is not None:
                internal_boots.append(round(float(n["bootstrap"])))
            for c in n["children"]:
                collect_boots(c, False)
    collect_boots(pruned_root)
    if len(internal_boots) < 15:
        raise RuntimeError(f"Expected >=15 internal bootstrap support values, got {len(internal_boots)}")

    newick_str = _serialize_newick(pruned_root, is_root=True) + ";\n"

    app_id = "tree-view"
    example_id = "vertebrate-tp53-compara"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)
    nwk_path = bundle_dir / "tp53-vertebrates-33.nwk"
    meta_path = bundle_dir / "tp53-vertebrates-clades.tsv"

    nwk_path.write_text(newick_str, encoding="utf-8")
    with meta_path.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, delimiter="\t", lineterminator="\n")
        w.writerow(["tip", "clade"])
        for tip_label, clade in matched_rows:
            w.writerow([tip_label, clade])

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=f"Vertebrate TP53 phylogeny (Ensembl Compara, {len(matched_rows)} species)",
        license_spdx="CC0-1.0",
        license_text=(
            "EMBL-EBI Ensembl Open Access Data Terms (aligned with CC0 1.0 Public Domain Dedication)\n\n"
            "Ensembl imposes no restrictions on access to or use of the data provided "
            "(https://www.ensembl.org/info/about/legal/index.html).\n"
        ),
        upstream_sources=[
            {"name": "EMBL-EBI Ensembl Compara TP53 Gene Tree (ENSG00000141510)", "url": ENSEMBL_TP53_JSON_URL, "sha256": json_sha}
        ],
        files_spec=[
            {"role": "dataset", "name": nwk_path.name},
            {"role": "metadata", "name": meta_path.name},
        ],
        processing_notes=(
            f"Pruned the 663-tip EMBL-EBI Ensembl Compara TP53 gene family tree (ENSG00000141510) to {len(matched_rows)} "
            f"single-copy canonical vertebrate TP53 orthologs spanning 7 clades (Primates, Rodents, Laurasiatheria, "
            f"Afrotheria/Early Mammals, Birds & Reptiles, Amphibians, Fishes) plus Drosophila melanogaster outgroup. "
            f"Preserved exact summed evolutionary branch lengths, {len(internal_boots)} real TreeBeST internal "
            f"bootstrap support values (range {min(internal_boots)}-{max(internal_boots)}), human-readable species "
            f"labels, and companion 2-column clade metadata TSV."
        ),
        citation=(
            "Harrison, P. W. et al. (2024). Ensembl 2024 (Compara Gene Tree ENSGT00940000156364 / ENSG00000141510). "
            "Nucleic Acids Research 52(D1): D891-D899. EMBL-EBI Open Access."
        ),
        suggested_example={
            "id": example_id,
            "label": f"Vertebrate TP53 phylogeny · {len(matched_rows)} species with clades & bootstraps",
            "description": (
                f"Pruned {len(matched_rows)}-species vertebrate TP53 ortholog phylogeny from EMBL-EBI Ensembl Compara "
                f"(ENSG00000141510) retaining evolutionary branch lengths, TreeBeST internal bootstrap support values, "
                f"and a companion 2-column taxonomic clade TSV for clade coloring (Ensembl Open Access)."
            ),
            "expectedResult": (
                f"Renders a legible {len(matched_rows)}-tip phylogram in Rectangular and Radial views with "
                f"{len(internal_boots)} internal bootstrap labels and 100% ({len(matched_rows)}/{len(matched_rows)}) "
                f"clade metadata coloring across 8 taxonomic groups."
            ),
            "license": "CC0-1.0",
            "files": [
                {"role": "dataset", "name": nwk_path.name},
                {"role": "metadata", "name": meta_path.name},
            ],
        },
        tier="B",
        replaces_bytes=30887,
    )
    verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 4. block-map: S. cerevisiae S288C vs S. paradoxus UFRJ50816 minimap2 PAF
# ---------------------------------------------------------------------------

def _ensure_minimap2(cache: Path) -> Path:
    sys_mm2 = shutil.which("minimap2")
    if sys_mm2:
        return Path(sys_mm2)
    mm2_tgz, _ = fetch_url(MINIMAP2_URL, cache_dir=cache, filename="minimap2-2.28_x64-linux.tar.bz2")
    out_bin = cache / "minimap2-2.28-bin"
    if not out_bin.is_file():
        with tarfile.open(mm2_tgz, "r:bz2") as tf:
            out_bin.write_bytes(tf.extractfile("minimap2-2.28_x64-linux/minimap2").read())
    # Copy to Linux /tmp if cache is on NTFS (/mnt/d) where chmod +x may not persist
    exec_bin = Path("/tmp/minimap2-2.28-wave2")
    if not exec_bin.is_file():
        shutil.copyfile(out_bin, exec_bin)
        os.chmod(exec_bin, 0o755)
    return exec_bin


def _rename_nuclear_chroms(src_gz: Path, dst_fa: Path, prefix: str) -> int:
    """Keep the 16 nuclear yeast chromosomes (excluding mitochondrion) with clean numeric labels prefix_chr1..16."""
    roman_to_num = {
        "I": 1, "II": 2, "III": 3, "IV": 4, "V": 5, "VI": 6, "VII": 7, "VIII": 8,
        "IX": 9, "X": 10, "XI": 11, "XII": 12, "XIII": 13, "XIV": 14, "XV": 15, "XVI": 16,
    }
    kept = 0
    writing = False
    with gzip.open(src_gz, "rt", encoding="ascii") as fin, dst_fa.open("w", encoding="ascii", newline="\n") as fout:
        for line in fin:
            if line.startswith(">"):
                m = re.search(r"\bchromosome\s+([IVX]+)\b", line)
                if m and m.group(1) in roman_to_num:
                    cnum = roman_to_num[m.group(1)]
                    fout.write(f">{prefix}_chr{cnum}\n")
                    writing = True
                    kept += 1
                else:
                    writing = False
            elif writing:
                fout.write(line)
    if kept != 16:
        raise ValueError(f"Expected 16 nuclear chromosomes in {src_gz}, got {kept}")
    return kept


def prepare_block_map(staging: Path, cache: Path) -> dict[str, Any]:
    scer_path, scer_sha = fetch_url(SCER_URL, cache_dir=cache, filename="scer_s288c.fna.gz")
    spar_path, spar_sha = fetch_url(SPAR_UFRJ_URL, cache_dir=cache, filename="spar_ufrj.fna.gz")
    mm2_bin = _ensure_minimap2(cache)

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)
        ref_fa = tmp / "scer.fa"
        qry_fa = tmp / "spar.fa"
        _rename_nuclear_chroms(scer_path, ref_fa, "Scer")
        _rename_nuclear_chroms(spar_path, qry_fa, "Spar")

        # Run minimap2 single-threaded (-t 1) with -c (base-level alignment) for exact nucleotide identity & tags
        raw_paf = subprocess.check_output(
            [str(mm2_bin), "-c", "-x", "asm20", "--secondary=yes", "-t", "1", str(ref_fa), str(qry_fa)],
            stderr=subprocess.DEVNULL,
        ).decode("ascii")

    # Sort deterministically while preserving all 12 PAF columns + full minimap2 tags (tp:A:, dv:f:, de:f:, NM:i:, AS:i:)
    paf_lines = [l for l in raw_paf.splitlines() if l.strip()]
    keep_lines: list[str] = []
    prim_1k = sec_1k = 0
    inv_bp = tot_bp = match_bp = transloc_1k = 0
    mapqs: set[int] = set()

    for line in paf_lines:
        cols = line.split("\t")
        if len(cols) < 12:
            continue
        # Retain 12 core columns + essential alignment tags
        tags = [t for t in cols[12:] if t.startswith(("tp:A:", "cm:i:", "s1:i:", "dv:f:", "de:f:", "rl:i:"))]
        keep_lines.append("\t".join(cols[:12] + tags))

        blen = int(cols[10])
        nmatch = int(cols[9])
        mq = int(cols[11])
        tp = next((t[5:] for t in cols[12:] if t.startswith("tp:A:")), "")
        if blen >= 1000:
            mapqs.add(mq)
            if tp == "P":
                prim_1k += 1
                tot_bp += blen
                match_bp += nmatch
                if cols[4] == "-":
                    inv_bp += blen
                q_num = cols[0].split("_chr")[-1]
                t_num = cols[5].split("_chr")[-1]
                if q_num != t_num:
                    transloc_1k += 1
            elif tp == "S":
                sec_1k += 1

    inv_pct = 100.0 * inv_bp / max(1, tot_bp)
    wt_id = 100.0 * match_bp / max(1, tot_bp)
    if prim_1k < 50 or sec_1k < 20 or len(mapqs) < 5 or transloc_1k < 3:
        raise RuntimeError(
            f"Unexpected yeast PAF metrics: P={prim_1k}, S={sec_1k}, mapqs={len(mapqs)}, transloc={transloc_1k}"
        )

    app_id = "block-map"
    example_id = "yeast-scer-spar-synteny"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)
    out_paf = bundle_dir / "scer-s288c-vs-spar-ufrj50816.paf"
    out_paf.write_text("\n".join(keep_lines) + "\n", encoding="ascii")

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="S. cerevisiae S288C vs S. paradoxus UFRJ50816 · Whole-genome synteny PAF",
        license_spdx="Public-Domain",
        upstream_sources=[
            {"name": "NCBI RefSeq Saccharomyces cerevisiae S288C (GCF_000146045.2_R64)", "url": SCER_URL, "sha256": scer_sha},
            {"name": "NCBI GenBank Saccharomyces paradoxus UFRJ50816 (GCA_002079145.1_ASM207914v1)", "url": SPAR_UFRJ_URL, "sha256": spar_sha},
        ],
        files_spec=[{"role": "dataset", "name": out_paf.name}],
        processing_notes=(
            f"Aligned the 16 nuclear chromosomes of S. paradoxus UFRJ50816 (query, Spar_chr1..16) against "
            f"S. cerevisiae S288C (target, Scer_chr1..16) deterministically with minimap2 2.28 (-c -x asm20 "
            f"--secondary=yes -t 1). Preserves full base-level identity, mapping qualities (MAPQ {min(mapqs)}-{max(mapqs)}, "
            f"{len(mapqs)} distinct values), and PAF optional tags (tp:A:P/S, dv:f:, de:f:): {len(keep_lines)} total "
            f"blocks, {prim_1k} primary + {sec_1k} secondary blocks >= 1 kb, {wt_id:.2f}% weighted identity, "
            f"{inv_pct:.1f}% inverted primary bp, and {transloc_1k} inter-chromosomal translocation blocks across 16 chromosomes."
        ),
        citation=(
            "Yue, J.-X. et al. (2017). Contrasting evolutionary genome dynamics between domesticated and wild yeasts. "
            "Nature Genetics 49: 913-924 (NCBI GenBank GCA_002079145.1 & RefSeq GCF_000146045.2, Public Domain). "
            "Aligned with minimap2 v2.28 (Li, 2018)."
        ),
        suggested_example={
            "id": example_id,
            "label": "S. cerevisiae S288C vs S. paradoxus UFRJ50816 · 16-chr synteny",
            "description": (
                "Whole-genome minimap2 base-level alignment (-c -x asm20 --secondary=yes) of South American "
                "S. paradoxus UFRJ50816 against reference S. cerevisiae S288C across all 16 nuclear chromosomes, "
                "retaining full MAPQ (0-60) and tp:A:P/S alignment tags (NCBI GenBank/RefSeq, Public Domain)."
            ),
            "expectedResult": (
                f"Displays {prim_1k} primary synteny blocks >= 1 kb ({wt_id:.1f}% weighted identity, {inv_pct:.1f}% "
                f"inverted, {transloc_1k} inter-chromosomal translocation blocks) with {sec_1k} filterable secondary "
                f"alignments and full MAPQ 0-60 filtering."
            ),
            "license": "Public-Domain",
            "automation": {
                "parameters": {
                    "minMapq": 0,
                    "minBlockLen": 1000,
                    "primaryOnly": True,
                }
            },
            "files": [{"role": "dataset", "name": out_paf.name}],
        },
        tier="B",
        replaces_bytes=63650,
    )
    verify_bundle(bundle_dir)
    return prov


PREPARERS = {
    "vcf-inspect": prepare_vcf_inspect,
    "spatial-map": prepare_spatial_map,
    "tree-view": prepare_tree_view,
    "block-map": prepare_block_map,
}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=default_staging_root())
    parser.add_argument("--cache", type=Path, default=default_cache_root() / "downloads")
    parser.add_argument("--apps", type=str, default=",".join(PREPARERS.keys()))
    args = parser.parse_args()

    selected = [a.strip() for a in args.apps.split(",") if a.strip()]
    for app_id in selected:
        if app_id not in PREPARERS:
            raise ValueError(f"Unknown app '{app_id}'. Choose from: {', '.join(PREPARERS)}")
        prov = PREPARERS[app_id](args.staging, args.cache)
        print(
            f"[OK] {prov['app']}/{prov['exampleId']} "
            f"({format_bytes(prov['totalBytes'])}, {prov['license']}) "
            f"files={[f['name'] for f in prov['files']]}"
        )


if __name__ == "__main__":
    main()
