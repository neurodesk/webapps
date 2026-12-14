"""Export one pair of systolic readings per participant from OSC-AUS-BPM v2.

Kauzlaričová et al. (2026), https://doi.org/10.5281/zenodo.20627164
Data licensed under https://creativecommons.org/licenses/by/4.0/
"""

import argparse
import csv
import hashlib
import json
from datetime import datetime
from pathlib import Path
from urllib.request import urlopen


URL = "https://zenodo.org/records/20627164/files/osc_aus_bpm_dataset_v2.json?download=1"
SHA256 = "68b71a29957cd001e66e575841d213998d40f683e7beb5ea9413438fecf798e0"


def systolic_pairs(data):
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError("OSC-AUS-BPM v2 checksum mismatch")
    first = {}
    for record in json.loads(data):
        # Dates are shifted per participant. Only compare within a participant.
        subject = record["personalId"]
        time = datetime.fromisoformat(record["creationDate"].replace("Z", "+00:00"))
        if subject not in first or time < first[subject][0]:
            first[subject] = time, record["sysPressureO"], record["sysPressureA"]
    if len(first) != 247:
        raise ValueError("Expected 247 participants")
    # Drop the source order as well as all identifiers and timestamps.
    return sorted((osc, aus) for _, osc, aus in first.values())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with urlopen(URL, timeout=120) as response:
        pairs = systolic_pairs(response.read())
    with args.output.open("w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(["oscillometric_mmHg", "auscultatory_mmHg"])
        writer.writerows(pairs)
