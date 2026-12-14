"""Prepare the public table examples outside the repository.

Source credits and transformations are in docs/quality/datascience.md.
Run with Python 3.12, NumPy 2.0.2, SciPy 1.14.1 and scikit-learn 1.5.2.
"""

import argparse
import csv
import hashlib
import io
import zipfile
from datetime import date, timedelta
from pathlib import Path
from urllib.request import urlopen

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import StratifiedKFold, cross_val_predict, train_test_split
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler


def read(url, digest, member=None):
    with urlopen(url, timeout=120) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Source checksum mismatch for {url}")
    if member:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            data = archive.read(member)
    return list(csv.reader(io.StringIO(data.decode("utf-8"))))


def write(path, header, rows):
    with path.open("w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)


def penguins(directory):
    header, *rows = read(
        "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
        "5ba2e6d6c1b00504d8cea85ab5a555da9911cc8c/analysis/measurements-v1/penguins.csv",
        "f204db2c753b0937caac3cb35258562c14f073e4bbc76be24b4c51ce22767a93",
    )
    # Compare the two groups within a species. Preserve the original missing values.
    write(directory / "adelie.csv", header, (row for row in rows if row[0] == "Adelie"))


def wisconsin(directory):
    records = read(
        "https://archive.ics.uci.edu/static/public/17/breast+cancer+wisconsin+diagnostic.zip",
        "bc154869ef13f753f9e2b5a17e248cfe1ba4b6721db7c4da9f4880e40b05d3af",
        "wdbc.data",
    )
    # Discard the identifier. These three prespecified means exclude derived
    # size measures highly correlated with radius (area and perimeter).
    header = ["outcome", "mean_radius", "mean_texture", "mean_smoothness"]
    rows = [({"B": 0, "M": 1}[r[1]], r[2], r[3], r[6]) for r in records]
    write(directory / "wisconsin.csv", header, rows)
    y = np.array([row[0] for row in rows])
    train, _ = train_test_split(np.arange(len(rows)), test_size=0.25, stratify=y, random_state=42)
    write(directory / "wisconsin-train.csv", header, (rows[i] for i in train))

    # No fitted model or scaling step sees the record it scores.
    x = np.array([row[1:] for row in rows], dtype=float)
    model = make_pipeline(StandardScaler(), LogisticRegression())
    folds = StratifiedKFold(n_splits=5, shuffle=True, random_state=42)
    scores = cross_val_predict(model, x, y, cv=folds, method="predict_proba")[:, 1]
    write(directory / "wisconsin-scores.csv", ["outcome", "score"],
          ((label, f"{score:.10f}") for label, score in zip(y, scores)))


def rentals(directory):
    header, *rows = read(
        "https://archive.ics.uci.edu/static/public/275/bike+sharing+dataset.zip",
        "b70182d0d0508e9abbb79306ce5c0cec34869000f8220175ac83d11dbe845401",
        "day.csv",
    )
    days = [dict(zip(header, row, strict=True)) for row in rows]
    if len(days) != 731 or any(date.fromisoformat(day["dteday"]) != date(2011, 1, 1) + timedelta(days=i)
                               for i, day in enumerate(days)):
        raise ValueError("Expected two complete years of daily observations")
    for year in ("2011", "2012"):
        write(directory / f"bikes-{year}.csv", header, (row for row in rows if row[1].startswith(year)))
    write(directory / "rentals.csv", ["date", "rentals"], ((d["dteday"], d["cnt"]) for d in days))
    write(directory / "weather.csv", ["date", "temp", "hum", "windspeed"],
          ((d["dteday"], d["temp"], d["hum"], d["windspeed"]) for d in days))
    # Reserve the final two weeks for evaluation. Scaling improves Holt convergence.
    write(directory / "rentals-training.csv", ["date", "rentals_thousands"],
          ((d["dteday"], int(d["cnt"]) / 1000) for d in days[:-14]))


def followup(directory):
    header, *rows = read(
        "https://archive.ics.uci.edu/static/public/519/heart+failure+clinical+records.zip",
        "f0739603e2f9573ffc7d509573cbf9bcb4cc889e4eea0f35a75bec68fc9163d7",
        "heart_failure_clinical_records_dataset.csv",
    )
    # Only follow-up time and event status are needed for Kaplan–Meier.
    time = header.index("time")
    event = header.index("DEATH_EVENT")
    write(directory / "followup-days.csv", ["days", "event"],
          sorted((int(row[time]), int(row[event])) for row in rows))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(exist_ok=True, parents=True)
    for prepare in (penguins, wisconsin, rentals, followup):
        prepare(args.output)
