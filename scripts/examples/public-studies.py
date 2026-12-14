# SPDX-License-Identifier: GPL-2.0-or-later
"""Prepare eight public examples outside the repository. See docs/quality/public-studies.md."""

import argparse
import csv
import gzip
import hashlib
import io
import itertools
import math
import struct
import subprocess
import tarfile
import zipfile
import zlib
from pathlib import Path

import numpy as np
from scipy.io import mmread

SLEEP = "https://physionet.org/files/psg-ipa/1.0.0/Sleep_stages/Annotations/manual/SN1_SleepStages_manual_scorer"
PBMC = "https://cf.10xgenomics.com/samples/cell-exp/1.1.0/pbmc3k/pbmc3k_"
BRAIN = "https://cf.10xgenomics.com/samples/spatial-exp/1.1.0/V1_Adult_Mouse_Brain/V1_Adult_Mouse_Brain_"
PLANT = "https://zenodo.org/records/11086647/files/Data_%26_Code_IGE_Arabidopsis.zip?download=1"
SOURCES = {
    "motion.zip": ("https://archive.ics.uci.edu/static/public/319/mhealth+dataset.zip",
                   "16ad0ce709f3f00df18f348610d15bce0884b79e2143f57f446493673f02b8e0"),
    "karate.tar.bz2": ("https://zenodo.org/records/18442776/files/download.tsv.ucidata-zachary.tar.bz2?download=1",
                       "37ad42a41e95a09c1d1e5de5ce9eae3a53d8170c6c4af6c4a0121885cafc2cef"),
    "scorer1.txt": (SLEEP + "1.txt", "a63fa50f175e95f4125e05dd8e49496f2cc49db166baf542757cf1942144b964"),
    "scorer2.txt": (SLEEP + "2.txt", "01a3737a71bef287d2c1f4a80321619126977f564fda65f8bd389938cd2a3595"),
    "pbmc.tgz": (PBMC + "filtered_gene_bc_matrices.tar.gz",
                 "847d6ebd9a1ec9a768f2be7e40ca42cbfe75ebeb6d76a4c24167041699dc28b5"),
    "pbmc-analysis.tgz": (PBMC + "analysis.tar.gz",
                          "dfbe664b9ad07f2b9fed189276d2e71570855df4656dc039bb0ffd8fb1c049e9"),
    "coronal.tgz": (BRAIN + "filtered_feature_bc_matrix.tar.gz",
                    "929ce41be6f9491f3d23223110301ac6f05d57e227bf8fb2baa6c16a9c4254ba"),
    "coronal-positions.tgz": (BRAIN + "spatial.tar.gz",
                              "46d6b05ba740f232d6bf4b27b9a8846815851e000985fb878f1364bab04e5bd4"),
    "igeGWAS_scores.csv": (PLANT, "8ef8a0e7a90e8c874bd17db5bc3841a9141e52f2653a7161e553e269ff08cc4d"),
    "metadat.tar.gz": ("https://cran.r-project.org/src/contrib/Archive/metadat/metadat_1.4-0.tar.gz",
                       "e750b5f243539a3f1ec6b06a6e8c402f2732f050bb2b6c4098b43bcffaf29ad3"),
    "fly.tar.gz": ("https://bioconductor.org/packages/3.24/data/experiment/src/contrib/pasillaBamSubset_0.52.0.tar.gz",
                   "84dab690cf4377a1baa68b49d1bdee1157df674eb90314c1485fcfe5d04242f7"),
}


def check(ok, message):
    if not ok:
        raise ValueError(message)


def download(url):
    command = ["curl", "--fail", "--location", "--retry", "2", "--max-time", "240", "--silent", "--show-error"]
    if url != PLANT:
        return subprocess.check_output([*command, url])
    # Read just the published summary CSV in the 2.7 GB archive. These offsets
    # come from the central directory of Zenodo 11086647. Check the member itself.
    blob = subprocess.check_output([*command, "--range", "2687981021-2695822940", "--max-filesize", "8100000", url])
    header = struct.unpack_from("<4s5H3I2H", blob)
    length, extra = header[-2:]
    check(header[0] == b"PK\x03\x04" and blob[30:30 + length].endswith(b"/igeGWAS_scores.csv"), "Wrong ZIP member")
    start = 30 + length + extra
    return zlib.decompress(blob[start:start + 7839919], -15)


def fetch(directory):
    directory.mkdir(parents=True, exist_ok=True)
    for name, (url, digest) in SOURCES.items():
        path = directory / name
        data = path.read_bytes() if path.exists() else download(url)
        check(hashlib.sha256(data).hexdigest() == digest, f"Checksum mismatch for {name}")
        if not path.exists():
            path.write_bytes(data)


def member(archive, name):
    data = archive.extractfile(name).read()
    return gzip.decompress(data) if name.endswith(".gz") else data


def write(path, header, rows):
    with path.open("w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output, delimiter="\t", lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)


def ratings(path):
    scores = {}
    with path.open(encoding="utf-8", newline="") as source:
        for row in csv.DictReader(source, skipinitialspace=True):
            label = row["Annotation"].strip()
            if not label.startswith("Sleep stage "):
                continue
            onset = int(row["Recording onset"])
            check(int(row["Duration"]) == 30 and onset not in scores, "Unexpected sleep epoch")
            scores[onset] = label.removeprefix("Sleep stage ")
    return scores


def tables(cache, output):
    left, right = (ratings(cache / f"scorer{i}.txt") for i in (1, 2))
    check(left.keys() == right.keys(), "Sleep scorers cover different epochs")
    pairs = [(left[t], right[t]) for t in sorted(left) if "?" not in (left[t], right[t])]
    check(len(pairs) == 898 and all(set(pair) <= {"W", "N1", "N2", "N3", "R"} for pair in pairs), "Check labels")
    write(output / "sleep-stages.tsv", ["scorer_1", "scorer_2"], pairs)

    with zipfile.ZipFile(cache / "motion.zip") as archive:
        lines = archive.read("MHEALTHDATASET/mHealth_subject1.log").decode().splitlines()
    # Label 4 is walking. Never concatenate separate stretches for an FFT.
    groups = itertools.groupby(lines, key=lambda row: row.split()[-1])
    walks = [list(rows) for label, rows in groups if label == "4"]
    check(len(walks) == 1 and len(walks[0]) == 3072, "Expected one uninterrupted walk")
    write(output / "walking.tsv", ["chest_x_m_s2"], ([line.split()[0]] for line in walks[0]))

    with tarfile.open(cache / "karate.tar.bz2") as archive:
        lines = member(archive, "ucidata-zachary/out.ucidata-zachary").decode().splitlines()
    edges = [line.split() for line in lines if not line.startswith("%")]
    check(len(edges) == 78 and all(len(row) == 2 for row in edges), "Check the edge list")
    write(output / "karate.tsv", ["source", "destination"], edges)


def meta_analysis(cache, output):
    with tarfile.open(cache / "metadat.tar.gz") as archive:
        for name in ("DESCRIPTION", "data/dat.bcg.rda", "man/dat.bcg.Rd"):
            (output / "metadat" / Path(name).name).write_bytes(member(archive, "metadat/" + name))
    # R reads the original published counts without installing the package.
    records = subprocess.check_output([
        "Rscript", "--vanilla", "-e", "load(commandArgs(TRUE)[1]); write.csv(dat.bcg, row.names=FALSE)",
        str(output / "metadat/dat.bcg.rda"),
    ])
    rows = []
    for study in csv.DictReader(io.StringIO(records.decode())):
        a, b, c, d = (int(study[key]) for key in ("tpos", "tneg", "cpos", "cneg"))
        effect = math.log((a / (a + b)) / (c / (c + d)))
        se = math.sqrt(1 / a - 1 / (a + b) + 1 / c - 1 / (c + d))
        rows.append((study["author"] + " " + study["year"], effect, se))
    check(len(rows) == 13, "Expected 13 trials")
    write(output / "metadat/bcg.tsv", ["study", "log_risk_ratio", "standard_error"], rows)


def coverage(cache, output):
    directory = output / "pasilla"
    with tarfile.open(cache / "fly.tar.gz") as archive:
        for name in ("DESCRIPTION", "man/pasillaBamSubset-package.Rd", "inst/extdata/untreated1_chr4.bam",
                     "inst/extdata/untreated1_chr4.bam.bai"):
            (directory / Path(name).name).write_bytes(member(archive, "pasillaBamSubset/" + name))
    # The BAM retains the whole reference header but only contains chromosome 4 reads.
    (directory / "dm3-chr4.bed").write_text("chr4\t0\t1351857\tchr4\n", encoding="ascii")


def associations(cache, output):
    with (cache / "igeGWAS_scores.csv").open(newline="") as source:
        table = io.StringIO()
        writer = csv.writer(table, delimiter="\t", lineterminator="\n")
        writer.writerow(["SNP", "CHR", "BP", "P"])
        for row in csv.DictReader(source):
            writer.writerow([row[key] for key in ("SNP", "chrom", "pos", "p_val_foc")])
    (output / "arabidopsis.tsv.gz").write_bytes(gzip.compress(table.getvalue().encode(), mtime=0))


def by_barcode(data, barcodes):
    rows = list(csv.reader(data.decode().splitlines()))[1:]
    mapping = {barcode: values for barcode, *values in rows}
    check(len(mapping) == len(rows) == len(barcodes) and mapping.keys() == set(barcodes), "Mismatched barcodes")
    return mapping


def cells(cache, output):
    prefix = "filtered_gene_bc_matrices/hg19/"
    with tarfile.open(cache / "pbmc.tgz") as archive:
        matrix = member(archive, prefix + "matrix.mtx")
        (output / "matrix.mtx.gz").write_bytes(gzip.compress(matrix, compresslevel=6, mtime=0))
        (output / "features.tsv").write_bytes(member(archive, prefix + "genes.tsv"))
        barcodes = member(archive, prefix + "barcodes.tsv")
        (output / "barcodes.tsv").write_bytes(barcodes)
    ids = barcodes.decode().splitlines()
    with tarfile.open(cache / "pbmc-analysis.tgz") as archive:
        coords = by_barcode(member(archive, "analysis/tsne/projection.csv"), ids)
        clusters = by_barcode(member(archive, "analysis/kmeans/3_clusters/clusters.csv"), ids)
    write(output / "embeddings.tsv", ["barcode", "tsne1", "tsne2", "cluster"],
          ([key, *coords[key], *clusters[key]] for key in ids))


def spatial(cache, output):
    with tarfile.open(cache / "coronal-positions.tgz") as archive:
        rows = csv.reader(member(archive, "spatial/tissue_positions_list.csv").decode().splitlines())
        positions = [(barcode, x, y) for barcode, tissue, _, _, y, x in rows if tissue == "1"]
    coords = {key: (x, y) for key, x, y in positions}
    prefix = "filtered_feature_bc_matrix/"
    with tarfile.open(cache / "coronal.tgz") as archive:
        ids = member(archive, prefix + "barcodes.tsv.gz").decode().splitlines()
        features = member(archive, prefix + "features.tsv.gz").decode().splitlines()
        counts = mmread(io.BytesIO(member(archive, prefix + "matrix.mtx.gz"))).tocsr()
    check(len(coords) == len(positions) == len(ids) and set(ids) == coords.keys(), "Mismatched tissue positions")
    check(counts.shape == (len(features), len(ids)), "Mismatched count matrix")
    genes = [row.split("\t")[1] for row in features]
    panel = ["Mbp", "Mobp", "Slc17a7", "Gfap", "Gad1"]
    check(all(genes.count(gene) == 1 for gene in panel), "Ambiguous feature name")
    # Use the entire library size, including genes outside the displayed panel.
    totals = np.asarray(counts.sum(axis=0)).ravel()
    check((totals > 0).all(), "Empty tissue spot")
    selected = counts[[genes.index(gene) for gene in panel], :].toarray().T
    values = np.log1p(selected / totals[:, None] * 10000)
    write(output / "coronal-spots.tsv", ["spot", "x", "y"], ([key, *coords[key]] for key in ids))
    write(output / "coronal-expr.tsv", ["spot", *panel], ([key, *row] for key, row in zip(ids, values, strict=True)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    fetch(args.cache)
    for subdir in ("metadat", "pasilla"):
        (args.output / subdir).mkdir(parents=True, exist_ok=True)
    for prepare in (tables, meta_analysis, coverage, associations, cells, spatial):
        prepare(args.cache, args.output)
