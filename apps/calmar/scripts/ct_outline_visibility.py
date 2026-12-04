#!/usr/bin/env python3
"""Opt-in: which lesion outlines of a prepared CT dataset does the CT itself show?

CPAISD's cores are drawn from perfusion imaging. Some coincide with tissue that
is already darker on the plain CT; many do not (a whole hemisphere outlined on
a CT that looks normal). A model taught to mark the second kind learns to
guess. This script measures, for each prepared case, how much darker the
outlined tissue is than the same place in the other hemisphere, and writes
DIR/visibility.json, which scripts/train_ct_lesion_model.py reads: an outline
that is not visibly darker is left out of training (neither lesion nor normal).

Measure, on the prealigned grid of scripts/prepare_ct_training.mjs: median
Hounsfield value inside the outline minus the median in its mirror image
across the midline, both restricted to brain tissue (the brain mask, 5 to 60
HU, so cerebrospinal fluid and bone do not count) and the mirror image to
tissue that is not itself outlined. An infarct that shows on CT is darker,
so the difference is negative.

The cut-off is not guessed: --calibrate DIR reads a prepared AISD folder,
whose labels say which acute infarcts a radiologist could see (2 clear,
3 blurred) and which not (4 invisible), and prints the measure for each kind.

    python3 scripts/ct_outline_visibility.py --calibrate ~/data/aisd/training
    python3 scripts/ct_outline_visibility.py --data ~/data/cpaisd/training --cutoff -2.0

Needs numpy.
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path

import numpy as np

TISSUE_HU = (5.0, 60.0)
MIN_VOXELS = 300          # 0.3 ml on the 1 mm grid: below this the medians are noise


def read(path: Path) -> np.ndarray:
    raw = gzip.open(path, "rb").read()
    dims = [int(v) for v in np.frombuffer(raw, "<i2", 8, 40)[1:4]]
    dtype = {2: "u1", 4: "<i2", 16: "<f4"}[int(np.frombuffer(raw, "<i2", 1, 70)[0])]
    return np.frombuffer(raw, dtype, dims[0] * dims[1] * dims[2], int(np.frombuffer(raw, "<f4", 1, 108)[0])).reshape(dims, order="F")


def contrast(ct: np.ndarray, brain: np.ndarray, region: np.ndarray, excluded: np.ndarray) -> dict | None:
    """Median HU in `region` minus median HU in its mirror image; None when either side has too little tissue."""
    tissue = (brain > 0) & (ct >= TISSUE_HU[0]) & (ct <= TISSUE_HU[1])
    inside = region & tissue
    mirror = region[::-1] & tissue & ~excluded          # the grid's first axis runs left to right
    if int(inside.sum()) < MIN_VOXELS or int(mirror.sum()) < MIN_VOXELS:
        return None
    return {"differenceHu": round(float(np.median(ct[inside]) - np.median(ct[mirror])), 2),
            "ml": round(int(region.sum()) / 1000, 2), "mirrorMl": round(int(mirror.sum()) / 1000, 2)}


def case_volumes(folder: Path):
    return read(folder / "ct.nii.gz").astype(np.float32), read(folder / "brain.nii.gz"), read(folder / "labels.nii.gz")


def quantiles(values: list[float]) -> str:
    if not values:
        return "none"
    q = np.percentile(values, [10, 25, 50, 75, 90])
    return f"n={len(values)}  p10 {q[0]:.1f}  p25 {q[1]:.1f}  median {q[2]:.1f}  p75 {q[3]:.1f}  p90 {q[4]:.1f}"


def calibrate(root: Path, cutoffs: list[float]) -> int:
    index = json.loads((root / "index.json").read_text())
    kinds = {2: "clear acute", 3: "blurred acute", 4: "invisible acute", 1: "old"}
    found: dict[int, list[float]] = {kind: [] for kind in kinds}
    for case in sorted(index["cases"]):
        ct, brain, labels = case_volumes(root / case)
        lesion = np.isin(labels, (1, 2, 3, 4, 5))
        for kind in kinds:
            measured = contrast(ct, brain, labels == kind, lesion)
            if measured:
                found[kind].append(measured["differenceHu"])
    print("Outline minus mirror image, in HU (negative = darker than the other side):")
    for kind, name in kinds.items():
        print(f"  {name:16} {quantiles(found[kind])}")
    seen, unseen = found[2] + found[3], found[4]
    print("\nIf an outline counts as visible when the difference is at or below the cut-off:")
    for cutoff in cutoffs:
        print(f"  cut-off {cutoff:5.1f} HU: {sum(1 for v in seen if v <= cutoff)}/{len(seen)} of the visible infarcts kept, "
              f"{sum(1 for v in unseen if v <= cutoff)}/{len(unseen)} of the invisible ones wrongly kept")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--data", help="prepared folder to write visibility.json into")
    parser.add_argument("--calibrate", help="prepared AISD folder: print the measure for visible and invisible infarcts")
    parser.add_argument("--cutoff", type=float, default=-2.0, help="an outline is visible at or below this difference in HU")
    args = parser.parse_args(argv)
    if args.calibrate:
        return calibrate(Path(args.calibrate).expanduser(), [-1.0, -1.5, -2.0, -2.5, -3.0, -4.0])
    if not args.data:
        parser.error("--data or --calibrate is required")
    root = Path(args.data).expanduser()
    index = json.loads((root / "index.json").read_text())
    notes = {}
    for case in sorted(index["cases"]):
        ct, brain, labels = case_volumes(root / case)
        outline = np.isin(labels, (1, 2, 3, 5))
        if not outline.any():
            continue
        measured = contrast(ct, brain, outline, outline | (labels == 4))
        # Too little tissue to measure (a small outline, or one that crosses the midline): not called invisible.
        notes[case] = {"visible": True, "measured": False} if measured is None else {"visible": measured["differenceHu"] <= args.cutoff, **measured}
    (root / "visibility.json").write_text(json.dumps(notes, indent=1) + "\n")
    by_split: dict[str, list[int]] = {}
    for case, note in notes.items():
        by_split.setdefault(index["cases"][case]["split"], []).append(int(note["visible"]))
    print(f"{root / 'visibility.json'}: cut-off {args.cutoff} HU; " + "; ".join(f"{split}: {sum(v)} of {len(v)} outlines visible" for split, v in sorted(by_split.items()))
          + f"; {sum(1 for n in notes.values() if n.get('measured') is False)} could not be measured")
    print("differences (HU): " + quantiles([n["differenceHu"] for n in notes.values() if "differenceHu" in n]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
