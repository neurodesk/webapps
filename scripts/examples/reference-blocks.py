"""Verify the T2T Consortium's published reference coordinates for Block Map.

Run with a directory containing the original PAF and two NCBI assembly reports.
See docs/quality/public-studies.md for the source links. No sequences are needed.
"""

import argparse
import hashlib
from pathlib import Path


def verified_lines(directory, name, sha256):
    data = (directory / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise ValueError(f"Unexpected source digest for {name}")
    return data.decode("ascii").splitlines()


def chromosome_lengths(report):
    lengths = {}
    for line in report:
        if line.startswith("#"):
            continue
        fields = line.split("\t")
        if fields[1] == "assembled-molecule" and fields[3] == "Chromosome":
            lengths[fields[9]] = int(fields[8])
    if len(lengths) != 24:
        raise ValueError("Expected the 22 autosomes and both sex chromosomes")
    return lengths


def prepare(directory):
    query = chromosome_lengths(verified_lines(
        directory, "chm13-report.txt", "f4ce48c1e49139f21b7194501ecc19969d51d37291b7d4a8379da57afe2d9863"))
    target = chromosome_lengths(verified_lines(
        directory, "grch38-report.txt", "aa733ce92719f6339b3a4540137d4322894434363314c4b7704ba6691e9eab66"))
    rows = verified_lines(
        directory, "grch38-chm13v2.paf", "f25f620a549f04dba877575b41ede989edb0edef0d082d32235b6d59665a4e22")
    seen = set()
    blocks = []
    for row in rows:
        fields = row.split("\t", 12)[:12]
        name = fields[0]
        if name != fields[5] or int(fields[1]) != query[name] or int(fields[6]) != target[name]:
            raise ValueError(f"Reference mismatch for {name}")
        if not (0 <= int(fields[2]) < int(fields[3]) <= query[name]
                and 0 <= int(fields[7]) < int(fields[8]) <= target[name]):
            raise ValueError(f"Out-of-bounds block for {name}")
        seen.add(name)
        blocks.append("\t".join(fields))
    if seen != query.keys() or len(blocks) != 747:
        raise ValueError("Incomplete reference coverage")
    (directory / "chm13v2-grch38-blocks.paf").write_bytes(("\n".join(blocks) + "\n").encode("ascii"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    prepare(parser.parse_args().directory)
