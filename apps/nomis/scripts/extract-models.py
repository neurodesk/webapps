#!/usr/bin/env python3
"""
Deterministic extractor for NOMIS FreeSurfer 6.0 normative LinearRegression models.

Run inside the official Neurodesk NOMIS container (`vnmd/nomis_20220225:20261012`):
  apptainer exec -B "$TMPDIR:$TMPDIR" nomis_20220225_20261012.simg \
    python3 apps/nomis/scripts/extract-models.py "$TMPDIR/nomis-models-v1.json"
"""
import hashlib
import json
import os
import pickle
import sys
import pandas as pd

NOMIS_ROOT = os.environ.get("NOMIS_ROOT", "/opt/nomis")
SUFFIX_DROP = ("curvind", "foldind", "gauscurv", "numvert", "meancurv", "thickstd")
NOISE_VOCAB = [
    "voxel",
    "surfaceholes",
    "surfaceholes2",
    "surfaceholes3",
    "cnr",
    "cnr2",
    "cnr3",
    "etiv",
    "etiv2",
    "etiv3",
    "etiv_x_surfaceholes",
    "etiv_x_cnr",
    "cnr_x_surfaceholes",
]
MAIN_VOCAB = ["age", "age2", "age3", "sex_m", "age_x_sex_m"]


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit(f"Usage: {sys.argv[0]} <output.json>")
    out_path = sys.argv[1]
    base = os.path.join(NOMIS_ROOT, "bin")

    meanage = float(pd.read_csv(os.path.join(base, "meanage.csv"), header=None).iloc[0, 0])
    meanetiv = float(pd.read_csv(os.path.join(base, "meanetiv.csv"), header=None).iloc[0, 0])
    meansurfaceholes = float(
        pd.read_csv(os.path.join(base, "meansurfaceholes.csv"), header=None).iloc[0, 0]
    )
    fslist = pd.read_csv(os.path.join(base, "fsvarlist.csv"))

    noise_idx = {k: i for i, k in enumerate(NOISE_VOCAB)}
    main_idx = {k: i for i, k in enumerate(MAIN_VOCAB)}

    atlases = {}
    total = 0
    for col in sorted(fslist.columns):
        vars_list = [x for x in fslist[col].dropna().tolist() if not x.endswith(SUFFIX_DROP)]
        mdir = os.path.join(base, "models", col, "Models")
        cdir = os.path.join(base, "models", col, "CNR_regions")
        entries = {}
        for var in vars_list:
            mean_cnr = float(pd.read_csv(os.path.join(cdir, f"{var}.csv")).iloc[0, 0])
            mse = float(pd.read_csv(os.path.join(mdir, f"{var}_mse.csv"), header=None).iloc[0, 0])
            with open(os.path.join(mdir, f"{var}_noise.sav"), "rb") as fh:
                nm = pickle.load(fh)
            ncols = list(pd.read_csv(os.path.join(mdir, f"{var}_noise.csv")).columns)
            with open(os.path.join(mdir, f"{var}.sav"), "rb") as fh:
                mm = pickle.load(fh)
            mcols = list(pd.read_csv(os.path.join(mdir, f"{var}.csv")).columns)
            assert len(ncols) == len(nm.coef_), f"noise length mismatch in {col}/{var}"
            assert len(mcols) == len(mm.coef_), f"main length mismatch in {col}/{var}"
            entries[var] = {
                "mc": mean_cnr,
                "mse": mse,
                "ni": float(nm.intercept_),
                "nf": [noise_idx[c] for c in ncols],
                "nc": [float(v) for v in nm.coef_],
                "mi": float(mm.intercept_),
                "mf": [main_idx[c] for c in mcols],
                "mcof": [float(v) for v in mm.coef_],
            }
            total += 1
        atlases[col] = entries

    revision_path = os.path.join(NOMIS_ROOT, "source-revision")
    source_revision = open(revision_path).read().strip() if os.path.exists(revision_path) else ""
    payload = {
        "schema_version": 1,
        "source_revision": source_revision,
        "license": "BSD-3-Clause",
        "means": {
            "age": meanage,
            "etiv": meanetiv,
            "surfaceholes": meansurfaceholes,
        },
        "noise_features": NOISE_VOCAB,
        "main_features": MAIN_VOCAB,
        "measure_count": total,
        "atlases": atlases,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    with open(out_path, "wb") as out:
        out.write(raw)
    print(f"Wrote {total} models to {out_path} ({len(raw)} bytes, sha256={hashlib.sha256(raw).hexdigest()})")


if __name__ == "__main__":
    main()
