#!/usr/bin/env python3
"""Opt-in: turn the CPAISD download into Hounsfield volumes with labels on one grid.

Reads what scripts/fetch_cpaisd.py unpacked (per slice: raw.dcm and mask.npz)
and writes, per study, DIR/nifti/<id>/ct.nii.gz (int16 Hounsfield units) and
labels.nii.gz in the layout scripts/convert_aisd.py uses, plus DIR/nifti/index.json,
so prepare_ct_training.mjs, benchmark_ct.mjs and train_ct_lesion_model.py take
either dataset.

What the labels are, as found in the data (1 Dec 2026):
  * CPAISD outlines the infarct core (mask value 1) and the penumbra (value 2).
    They come from perfusion imaging, not from what the plain CT shows: the
    penumbra has the density of normal brain, and a core can be invisible too.
  * Only a slab of each study is outlined (a median of 17 slices in 92): the
    slices perfusion covered. Nothing is known about the rest of the head.
Written labels, in the AISD numbering so the same tools apply:
  2  core                         counted as lesion
  4  penumbra                     tissue at risk, not infarct: never scored or trained on
  6  outside the outlined slices  not assessed: never scored or trained on
  0  elsewhere inside the outlined slices: taken as not infarcted

Studies are given short ids (cp000 ...) in the order of the dataset's
summary.csv. `split` is "train" for CPAISD's training fold and "test" for its
validation and test folds together (20 studies kept away from training); the
original fold is kept as `fold`.

Two training-fold studies the model already reads well, with a known time
from onset, are set aside as `split: "demo"`: candidates for the app's example
scans, used neither for training nor in the held-out score.

Six studies run from the vertex down into the neck or chest. They are cut to
the top 200 mm, which holds the head and all their outlines. One study covers
32 mm only and is refused: it is not a head CT.

    python3 scripts/convert_cpaisd.py --cpaisd ~/data/cpaisd
    ... --seconds 150      (stops after that long; run again to continue)
    ... --studies cp003,cp017 --force

Needs numpy. CC BY 4.0: cite Umerenkov et al., https://doi.org/10.5281/zenodo.10892316
"""
from __future__ import annotations

import argparse
import csv
import importlib.util
import json
import sys
import time
from pathlib import Path

import numpy as np


def _load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


aisd = _load("convert_aisd")
fetch = _load("fetch_cpaisd")

CORE, PENUMBRA = 1, 2                      # values in CPAISD's mask.npz
OUT_CORE, OUT_PENUMBRA, OUT_NOT_ASSESSED = 2, 4, 6
DEMO_CANDIDATES = ("cp015", "cp073")        # 75 F, 1 h from onset; 84 F, 1.5 h, NIHSS 15
HEAD_MM = 200.0                            # a head from the vertex to below the foramen magnum
MIN_COVER_MM = 100.0
AIR_HU = -1024


def convert_study(row: dict, index: int, root: Path, out: Path) -> dict:
    study = root / row["part"] / row["name"]
    folders = sorted(p for p in study.iterdir() if p.is_dir())
    if not folders:
        raise aisd.ScanError("no slice folders")
    slices = []
    for folder in folders:
        item = aisd.read_slice(folder / "raw.dcm")
        with np.load(folder / "mask.npz") as data:
            item["mask"] = data["mask"]
        slices.append(item)
    first = slices[0]
    if any(s.get("Modality") != "CT" for s in slices):
        raise aisd.ScanError("not a CT series")
    same = ("ImageOrientationPatient", "PixelSpacing", "Rows", "Columns")
    if any(s.get(key) != first.get(key) for s in slices for key in same):
        raise aisd.ScanError("slices differ in orientation, spacing or size")
    orientation = aisd.numbers(first["ImageOrientationPatient"])
    x_dir, y_dir = orientation[:3], orientation[3:]
    normal = np.cross(x_dir, y_dir)
    slices.sort(key=lambda s: float(aisd.numbers(s["ImagePositionPatient"]) @ normal))
    positions = np.array([aisd.numbers(s["ImagePositionPatient"]) for s in slices])
    along = positions @ normal
    extent = float(along[-1] - along[0])
    if extent < MIN_COVER_MM:
        raise aisd.ScanError(f"covers {extent:.0f} mm only: not a head CT")
    if abs(normal[2]) < 0.7:
        raise aisd.ScanError("not an axial series")
    # `along` grows towards the head when the normal points up; keep the top of a scan that runs into the neck.
    top_last = normal[2] > 0
    cropped = 0
    if extent > HEAD_MM + 20:
        keep = (along >= along[-1] - HEAD_MM) if top_last else (along <= along[0] + HEAD_MM)
        if any(np.any(np.isin(s["mask"], (CORE, PENUMBRA))) for s, kept in zip(slices, keep) if not kept):
            raise aisd.ScanError("outlines lie below the top 200 mm of a long scan")
        cropped = int((~keep).sum())
        slices = [s for s, kept in zip(slices, keep) if kept]
        positions = positions[keep]
    row_spacing, col_spacing = (float(v) for v in aisd.numbers(first["PixelSpacing"]))

    raw = np.stack([s["mask"] for s in slices])
    unknown = sorted(set(np.unique(raw).tolist()) - {0, CORE, PENUMBRA})
    if unknown:
        raise aisd.ScanError(f"mask values other than 0, 1, 2: {unknown}")
    outlined = np.flatnonzero(raw.reshape(len(slices), -1).any(1))
    if not outlined.size:
        raise aisd.ScanError("no outline in this study")
    labels_raw = np.zeros(raw.shape, np.uint8)
    labels_raw[raw == CORE] = OUT_CORE
    labels_raw[raw == PENUMBRA] = OUT_PENUMBRA
    labels_raw[:outlined[0]] = OUT_NOT_ASSESSED
    labels_raw[outlined[-1] + 1:] = OUT_NOT_ASSESSED

    # Values below air are the scanner's padding outside the field of view.
    hu_slices = [np.maximum(s["hu"], AIR_HU) for s in slices]
    hu, origin, step, shift_px, offset_max = aisd.rectify(hu_slices, positions, x_dir, y_dir, (row_spacing, col_spacing), AIR_HU, nearest=False)
    labels, *_ = aisd.rectify(list(labels_raw), positions, x_dir, y_dir, (row_spacing, col_spacing), OUT_NOT_ASSESSED, nearest=True)
    if offset_max > 0.5 * abs(step):
        raise aisd.ScanError(f"slices are unevenly spaced (up to {offset_max:.1f} mm from a regular grid)")
    hu, labels = hu[:, ::-1, :], labels[:, ::-1, :]
    rows = hu.shape[1]
    lps = np.eye(4)
    lps[:3, 0] = x_dir * col_spacing
    lps[:3, 1] = -y_dir * row_spacing
    lps[:3, 2] = normal * step
    lps[:3, 3] = origin + y_dir * row_spacing * (rows - 1)
    affine = np.diag([-1.0, -1.0, 1.0, 1.0]) @ lps

    scan = f"cp{index:03d}"
    target = out / scan
    target.mkdir(parents=True, exist_ok=True)
    hu_int = np.clip(np.round(hu), -32768, 32767).astype(np.int16)
    aisd.write_gz(target / "ct.nii.gz", aisd.nifti_bytes(hu_int, affine, "int16", f"CPAISD {scan} CT, Hounsfield units"))
    aisd.write_gz(target / "labels.nii.gz", aisd.nifti_bytes(labels.astype(np.uint8), affine, "uint8", f"CPAISD {scan} 2 core 4 penumbra 6 n/a"))

    voxel_ml = row_spacing * col_spacing * abs(step) / 1000.0
    number = lambda text: float(text) if text.replace(".", "", 1).isdigit() else None
    record = {
        "id": scan, "studyUid": row["name"], "fold": row["part"], "split": "train" if row["part"] == "train" else "test",
        "dims": [int(hu.shape[2]), int(hu.shape[1]), int(hu.shape[0])],
        "spacingMm": [round(col_spacing, 4), round(row_spacing, 4), round(abs(step), 3)],
        "sliceThicknessMm": float(first["SliceThickness"]) if first.get("SliceThickness") else None,
        "sliceOffsetMaxMm": round(offset_max, 2),
        "gantryTiltDeg": float(first["GantryDetectorTilt"]) if first.get("GantryDetectorTilt") else 0.0,
        "tiltShiftMaxPx": round(shift_px, 1),
        "slicesCutBelowHead": cropped,
        "outlinedSlices": [int(outlined[0]), int(outlined[-1])], "outlinedMm": round((int(outlined[-1]) - int(outlined[0]) + 1) * abs(step), 1),
        "lesionMl": round(float((labels == OUT_CORE).sum()) * voxel_ml, 2),
        "labelMl": {"core": round(float((labels == OUT_CORE).sum()) * voxel_ml, 2), "penumbra": round(float((labels == OUT_PENUMBRA).sum()) * voxel_ml, 2)},
        "manufacturer": row.get("manufacturer"), "model": row.get("model"), "kernel": first.get("ConvolutionKernel"), "kvp": first.get("KVP"),
        "ageYears": int(row["age"]) if row.get("age", "").isdigit() else None,
        "sex": row["sex"] if row.get("sex") in ("M", "F") else None,
        "nihss": int(row["nihss"]) if row.get("nihss", "").isdigit() else None,
        "hoursFromOnset": row.get("time") if row.get("time") not in (None, "", "unknown") else None,
        "hoursFromOnsetNumber": number(row.get("time", "")),
        "angiography": {"True": True, "False": False}.get(row.get("dsa")), "died": {"True": True, "False": False}.get(row.get("lethality")),
    }
    (target / "record.json").write_text(json.dumps(record, indent=1) + "\n")
    return record


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--cpaisd", required=True, help="the folder fetch_cpaisd.py wrote")
    parser.add_argument("--out", help="default: <cpaisd>/nifti")
    parser.add_argument("--studies", help="comma-separated ids (cp000 ...) to convert")
    parser.add_argument("--seconds", type=float, default=0, help="stop starting new studies after this long")
    parser.add_argument("--force", action="store_true", help="convert again what is already there")
    args = parser.parse_args(argv)

    base = Path(args.cpaisd).expanduser().resolve()
    root = next((p.parent for p in (base / "extracted").rglob("summary.csv")), None) if (base / "extracted").is_dir() else None
    if root is None:
        print(f"{base / 'extracted'} holds no summary.csv: run fetch_cpaisd.py first.", file=sys.stderr)
        return 2
    out = Path(args.out).expanduser().resolve() if args.out else base / "nifti"
    repository = next((p for p in Path(__file__).resolve().parents if (p / "packages" / "calmar").is_dir()), None)
    if repository and (out == repository or repository in out.parents):
        print("Choose --out outside the repository.", file=sys.stderr)
        return 2
    out.mkdir(parents=True, exist_ok=True)
    with (root / "summary.csv").open(newline="", encoding="utf-8-sig") as handle:
        rows = list(csv.DictReader(handle))
    wanted = set(args.studies.split(",")) if args.studies else None
    failed_path = out / "failed.json"
    failed = json.loads(failed_path.read_text()) if failed_path.exists() else {}
    started, new = time.time(), 0
    for index, row in enumerate(rows):
        scan = f"cp{index:03d}"
        if wanted and scan not in wanted:
            continue
        if not args.force and ((out / scan / "record.json").exists() or (scan in failed and not wanted)):
            continue
        if args.seconds and time.time() - started > args.seconds:
            break
        try:
            record = convert_study(row, index, root, out)
            failed.pop(scan, None)
            print(f"{scan} {record['fold']:5} {record['dims']} {record['spacingMm'][2]} mm, core {record['labelMl']['core']} ml, penumbra {record['labelMl']['penumbra']} ml"
                  + (f", {record['slicesCutBelowHead']} slices cut below the head" if record["slicesCutBelowHead"] else ""))
        except (aisd.ScanError, OSError, KeyError, ValueError) as error:
            failed[scan] = str(error)
            print(f"{scan} REFUSED: {error}")
        failed_path.write_text(json.dumps(failed, indent=1) + "\n")
        new += 1

    scans = {}
    for index in range(len(rows)):
        path = out / f"cp{index:03d}" / "record.json"
        if path.exists():
            scans[f"cp{index:03d}"] = json.loads(path.read_text())
            if f"cp{index:03d}" in DEMO_CANDIDATES:
                scans[f"cp{index:03d}"]["split"] = "demo"
    (out / "index.json").write_text(json.dumps({
        "dataset": "CPAISD", "source": fetch.RECORD, "licence": fetch.LICENCE, "citation": fetch.CITATION,
        "labels": {"2": "core (lesion)", "4": "penumbra (not scored)", "6": "outside the outlined slices (not scored)"},
        "note": "Outlines come from perfusion imaging and cover a slab of each study; see convert_cpaisd.py.",
        "scans": scans, "failed": failed,
    }, indent=1) + "\n")
    left = len([1 for i in range(len(rows)) if (not wanted or f"cp{i:03d}" in wanted) and f"cp{i:03d}" not in scans and f"cp{i:03d}" not in failed])
    print(f"\n{out / 'index.json'}: {len(scans)} studies converted, {len(failed)} refused, {left} still to do ({new} handled in this run).")
    return 3 if left else 0


if __name__ == "__main__":
    sys.exit(main())
