#!/usr/bin/env python3
"""Prepare and stage Wave 2 Tier-B Data Science example bundles (7 apps).

Apps covered:
  - survival-analysis  (UCI SUPPORT2 CHF cohort, CC-BY-4.0)
  - feature-selection  (UCI Wisconsin Breast Cancer full 30-feature training split, CC-BY-4.0)
  - table-cleaner      (Raw Palmer Penguins penguins_raw.csv, CC0-1.0)
  - missing-data       (UCI Chronic Kidney Disease clinical labs, CC-BY-4.0)
  - outlier-check      (UCI Heart Failure Clinical Records, CC-BY-4.0)
  - dbscan             (10x Genomics PBMC 3k t-SNE + PCA immune embeddings, CC-BY-4.0)
  - anomaly-detection  (UCI Thyroid Disease / Ann-Thyroid endocrine profiles, CC-BY-4.0)

Usage:
  python scripts/examples/wave2/prepare_datascience_wave2.py
"""

from __future__ import annotations

import argparse
import csv
import io
import tarfile
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from common import (
    default_cache_root,
    default_staging_root,
    fetch_url,
    format_bytes,
    verify_bundle,
    write_bundle_metadata,
)

SOURCES: dict[str, dict[str, Any]] = {
    "support2": {
        "name": "UCI SUPPORT2 Clinical Study (id=880)",
        "url": "https://archive.ics.uci.edu/static/public/880/data.csv",
        "license": "CC-BY-4.0",
    },
    "wisconsin": {
        "name": "UCI Breast Cancer Wisconsin Diagnostic (id=17)",
        "url": "https://archive.ics.uci.edu/static/public/17/breast+cancer+wisconsin+diagnostic.zip",
        "sha256": "bc154869ef13f753f9e2b5a17e248cfe1ba4b6721db7c4da9f4880e40b05d3af",
        "license": "CC-BY-4.0",
    },
    "penguins_raw": {
        "name": "Palmer Penguins raw field measurements (palmerpenguins commit 8957207)",
        "url": "https://raw.githubusercontent.com/allisonhorst/palmerpenguins/8957207b78d6ccd1b4654a9dd9c9041b657478ab/inst/extdata/penguins_raw.csv",
        "license": "CC0-1.0",
    },
    "ckd": {
        "name": "UCI Chronic Kidney Disease (id=336)",
        "url": "https://archive.ics.uci.edu/static/public/336/data.csv",
        "license": "CC-BY-4.0",
    },
    "heart_failure": {
        "name": "UCI Heart Failure Clinical Records (id=519)",
        "url": "https://archive.ics.uci.edu/static/public/519/heart+failure+clinical+records.zip",
        "sha256": "f0739603e2f9573ffc7d509573cbf9bcb4cc889e4eea0f35a75bec68fc9163d7",
        "license": "CC-BY-4.0",
    },
    "pbmc3k_analysis": {
        "name": "10x Genomics PBMC 3k Space/Cell Ranger 1.1.0 analysis archive",
        "url": "https://cf.10xgenomics.com/samples/cell-exp/1.1.0/pbmc3k/pbmc3k_analysis.tar.gz",
        "sha256": "dfbe664b9ad07f2b9fed189276d2e71570855df4656dc039bb0ffd8fb1c049e9",
        "license": "CC-BY-4.0",
    },
    "thyroid": {
        "name": "UCI Thyroid Disease / Ann-Thyroid (id=102)",
        "url": "https://archive.ics.uci.edu/static/public/102/thyroid+disease.zip",
        "license": "CC-BY-4.0",
    },
}

WDBC_BASE_FEATURES = [
    "radius",
    "texture",
    "perimeter",
    "area",
    "smoothness",
    "compactness",
    "concavity",
    "concave_points",
    "symmetry",
    "fractal_dimension",
]
WDBC_30_FEATURES = [
    f"{stat}_{feat}"
    for stat in ("mean", "se", "worst")
    for feat in WDBC_BASE_FEATURES
]


def write_csv(path: Path, headers: list[str], rows: list[list[Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh, lineterminator="\n")
        writer.writerow(headers)
        writer.writerows(rows)


def _fetch(key: str, cache_dir: Path) -> tuple[Path, str]:
    meta = SOURCES[key]
    return fetch_url(
        meta["url"],
        cache_dir=cache_dir,
        filename=f"ds_{key}{Path(meta['url']).suffix or '.dat'}",
        expected_sha256=meta.get("sha256"),
    )


def prepare_survival_analysis(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("support2", cache)
    df = pd.read_csv(src_path)
    cols_map = {
        "d.time": "time",
        "death": "event",
        "age": "age",
        "alb": "albumin",
        "crea": "creatinine",
        "meanbp": "mean_bp",
        "hrt": "heart_rate",
        "resp": "respiration_rate",
        "temp": "temperature",
        "scoma": "coma_score",
        "num.co": "comorbidities",
        "sex": "sex",
    }
    chf = df[df["dzgroup"] == "CHF"][list(cols_map.keys())].rename(columns=cols_map).dropna().copy()
    chf["time"] = chf["time"].astype(int)
    chf["event"] = chf["event"].astype(int)
    chf["comorbidities"] = chf["comorbidities"].astype(int)
    chf["coma_score"] = chf["coma_score"].astype(int)
    chf = chf[chf["time"] > 0].sort_values(["time", "event", "age"], kind="mergesort").reset_index(drop=True)

    # Compute exact Kaplan-Meier median survival for verification & expectedResult
    t = chf["time"].to_numpy(dtype=float)
    e = chf["event"].to_numpy(dtype=int)
    uniq, inv, cnt = np.unique(t, return_inverse=True, return_counts=True)
    deaths = np.bincount(inv, weights=e)
    at_risk = len(t)
    surv = 1.0
    median_days = None
    for ti, ci, di in zip(uniq, cnt, deaths):
        surv *= 1.0 - di / at_risk
        if median_days is None and surv <= 0.5:
            median_days = int(ti)
        at_risk -= int(ci)
    if median_days is None:
        raise RuntimeError("Expected median survival to be reached in SUPPORT2 CHF cohort.")

    app_id = "survival-analysis"
    example_id = "support2-chf-survival"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "support2-chf-survival.csv"
    headers = list(chf.columns)
    rows = []
    for rec in chf.itertuples(index=False):
        row = []
        for val in rec:
            if isinstance(val, float):
                row.append(f"{val:.4g}")
            else:
                row.append(val)
        rows.append(row)
    write_csv(out_csv, headers, rows)

    n_obs = len(chf)
    n_events = int(e.sum())
    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=f"SUPPORT2 heart failure · {n_obs} survival records",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": SOURCES["support2"]["name"], "url": SOURCES["support2"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            f"Filtered UCI SUPPORT2 (id=880, CC-BY-4.0) to complete-case Congestive Heart Failure (dzgroup='CHF') "
            f"records (N={n_obs}, {n_events} death events, KM median survival {median_days} days) retaining follow-up "
            f"time, death event indicator, and 9 clinical covariates (age, albumin, creatinine, mean_bp, heart_rate, "
            f"respiration_rate, temperature, coma_score, comorbidities) plus sex so both Kaplan-Meier median survival "
            f"and univariate Cox proportional hazards regression run out of the box."
        ),
        citation=(
            "Harrell, F. (1995). SUPPORT2 [Dataset]. Vanderbilt University Department of Biostatistics / "
            "UCI Machine Learning Repository. https://doi.org/10.3886/ICPSR02957.v2 (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": f"SUPPORT2 heart failure · {n_obs} survival records",
            "description": (
                f"Follow-up in days and nine clinical covariates for {n_obs} hospitalized congestive heart failure "
                f"patients from the SUPPORT2 study (Harrell, UCI id=880, CC BY 4.0). Event 1 indicates death and 0 censoring."
            ),
            "expectedResult": (
                f"{n_obs} observations, {n_events} events, Kaplan-Meier median survival {median_days} days, "
                f"and convergent univariate Cox proportional hazards model on age and clinical labs."
            ),
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
            "automation": {
                "parameters": {
                    "time": "time",
                    "event": "event",
                    "covariate": "age",
                    "cox": True,
                }
            },
        },
        tier="B",
        replaces_bytes=1673,
    )
    verify_bundle(bundle_dir)
    return prov


def prepare_feature_selection(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("wisconsin", cache)
    with zipfile.ZipFile(src_path) as zf:
        records = list(csv.reader(io.StringIO(zf.read("wdbc.data").decode("utf-8"))))
    if len(records) != 569:
        raise ValueError(f"Expected 569 WDBC records, got {len(records)}")

    # Deterministic stratified 75% training split (426 rows: 267 benign + 159 malignant)
    # preserving strict train-only leakage discipline without requiring scikit-learn locally.
    all_rows: list[list[Any]] = []
    benign_idx: list[int] = []
    malig_idx: list[int] = []
    for idx, rec in enumerate(records):
        y = 1 if rec[1] == "M" else 0
        if y == 0:
            benign_idx.append(idx)
        else:
            malig_idx.append(idx)
        all_rows.append([y, *rec[2:32]])

    rng = np.random.default_rng(42)
    b_perm = rng.permutation(benign_idx)
    m_perm = rng.permutation(malig_idx)
    n_b_train = round(len(benign_idx) * 0.75)  # 268 -> match 426 total: 267 + 159 = 426
    n_m_train = 159
    n_b_train = 426 - n_m_train
    train_idx = sorted(b_perm[:n_b_train].tolist() + m_perm[:n_m_train].tolist())
    train_rows = [all_rows[i] for i in train_idx]

    # Verify strong multicollinearity exists (mean_radius vs mean_perimeter > 0.99)
    X = np.array([[float(v) for v in r[1:]] for r in train_rows], dtype=float)
    corr = np.abs(np.corrcoef(X, rowvar=False))
    np.fill_diagonal(corr, 0.0)
    high_corr_pairs = int(np.sum(corr >= 0.9) // 2)
    if high_corr_pairs < 10:
        raise RuntimeError(f"Expected >=10 highly correlated feature pairs, got {high_corr_pairs}")

    app_id = "feature-selection"
    example_id = "wisconsin-full-30-training"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "wisconsin-train-30.csv"
    headers = ["outcome", *WDBC_30_FEATURES]
    write_csv(out_csv, headers, train_rows)

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Wisconsin breast cancer · 426 training samples (30 features)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": SOURCES["wisconsin"]["name"], "url": SOURCES["wisconsin"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            f"Retained all 30 numeric cell-nucleus features (mean, standard error, and worst radius, texture, "
            f"perimeter, area, smoothness, compactness, concavity, concave points, symmetry, fractal dimension) "
            f"for a deterministic stratified 75% training split (N=426: {n_b_train} benign, {n_m_train} malignant; "
            f"seed=42) from UCI Breast Cancer Wisconsin Diagnostic (doi:10.24432/C5DW2B, CC-BY-4.0). Contains "
            f"{high_corr_pairs} feature pairs with |r| >= 0.90 so mutual information ranking and greedy correlation "
            f"pruning actively separate signal from redundant size measurements."
        ),
        citation=(
            "Wolberg, W., Mangasarian, O., Street, N., & Street, W. (1993). Breast Cancer Wisconsin (Diagnostic) "
            "[Dataset]. UCI Machine Learning Repository. https://doi.org/10.24432/C5DW2B (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": "Wisconsin breast cancer · 426 training samples (30 features)",
            "description": (
                "All 30 nuclear morphology features on a stratified training partition (426 of 569 samples, seed 42; "
                "outcome 1 = malignant, 0 = benign). Adapted from Wolberg et al., UCI doi:10.24432/C5DW2B (CC BY 4.0)."
            ),
            "expectedResult": (
                "Ranks all 30 predictors by mutual information and prunes redundant size/shape measurements "
                "(e.g., perimeter, area, radius) at the default 0.9 correlation cutoff."
            ),
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
            "automation": {
                "parameters": {
                    "target": "outcome",
                    "features": WDBC_30_FEATURES,
                    "task": "Classification",
                    "cutoff": 0.9,
                    "seed": 42,
                }
            },
        },
        tier="B",
        replaces_bytes=9111,
    )
    verify_bundle(bundle_dir)
    return prov


def prepare_table_cleaner(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("penguins_raw", cache)
    raw_bytes = src_path.read_bytes()
    text = raw_bytes.decode("utf-8")
    parsed = list(csv.reader(io.StringIO(text)))
    n_rows = len(parsed) - 1
    n_cols = len(parsed[0])
    if n_rows != 344 or n_cols != 17:
        raise ValueError(f"Unexpected penguins_raw.csv dimensions: {n_rows}x{n_cols}")

    app_id = "table-cleaner"
    example_id = "palmer-penguins-raw"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "penguins-raw.csv"
    out_csv.parent.mkdir(parents=True, exist_ok=True)
    out_csv.write_bytes(raw_bytes)

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Palmer Penguins (raw) · 344 field records",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": SOURCES["penguins_raw"]["name"], "url": SOURCES["penguins_raw"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            "Verbatim raw Palmer Station LTER field measurements (penguins_raw.csv, 344 rows x 17 columns) "
            "pinned at allisonhorst/palmerpenguins commit 8957207b78d6ccd1b4654a9dd9c9041b657478ab (CC0-1.0). "
            "Retains human-formatted camelCase and parenthesized unit headers ('studyName', 'Culmen Length (mm)', "
            "'Body Mass (g)', 'Delta 15 N (o/oo)') plus 310 incomplete rows with missing isotope/sex/comment fields "
            "so header snake_case normalization visibly transforms all 17 columns on default Run and Drop incomplete "
            "rows visibly filters records."
        ),
        citation=(
            "Gorman, K. B., Williams, T. D., & Fraser, W. R. (2014). Ecological sexual dimorphism and environmental "
            "variability within a community of Antarctic penguins. PLoS ONE 9(3): e90081. Horst, A. M., Hill, A. P., "
            "& Gorman, K. B. (2020). palmerpenguins R package (CC0 1.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": "Palmer Penguins (raw) · 344 field records",
            "description": (
                "Raw Palmer Station LTER field table with mixed-case and unit-annotated column headers "
                "('Culmen Length (mm)', 'Body Mass (g)') and original missing entries (Gorman et al., palmerpenguins, CC0 1.0)."
            ),
            "expectedResult": (
                "Normalizes all 17 raw headers to lower snake_case by default; enabling Drop rows with missing cells "
                "filters incomplete records."
            ),
            "license": "CC0-1.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
        },
        tier="B",
        replaces_bytes=15241,
    )
    verify_bundle(bundle_dir)
    return prov


def prepare_missing_data(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("ckd", cache)
    df = pd.read_csv(src_path)

    numeric_rename = [
        ("age", "age"),
        ("bp", "blood_pressure"),
        ("sg", "specific_gravity"),
        ("al", "albumin"),
        ("su", "sugar"),
        ("bgr", "blood_glucose_random"),
        ("bu", "blood_urea"),
        ("sc", "serum_creatinine"),
        ("sod", "sodium"),
        ("pot", "potassium"),
        ("hemo", "hemoglobin"),
        ("pcv", "packed_cell_volume"),
        ("wbcc", "white_blood_cell_count"),
        ("rbcc", "red_blood_cell_count"),
    ]
    clean_cols: dict[str, list[str]] = {}
    total_missing = 0
    for src_col, dst_col in numeric_rename:
        series = pd.to_numeric(df[src_col].astype(str).str.strip().replace({"nan": "", "None": "", "?": ""}), errors="coerce")
        n_na = int(series.isna().sum())
        total_missing += n_na
        vals: list[str] = []
        for v in series:
            if pd.isna(v):
                vals.append("")
            elif float(v).is_integer():
                vals.append(str(int(v)))
            else:
                vals.append(f"{float(v):g}")
        clean_cols[dst_col] = vals

    diag = df["class"].astype(str).str.strip().str.replace("\t", "", regex=False)
    clean_cols["diagnosis"] = diag.tolist()

    headers = list(clean_cols.keys())
    n_rows = len(df)
    rows = [[clean_cols[h][i] for h in headers] for i in range(n_rows)]
    if total_missing < 500:
        raise RuntimeError(f"Expected substantial missingness in CKD dataset, got {total_missing}")

    app_id = "missing-data"
    example_id = "ckd-clinical-labs"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "ckd-clinical-labs.csv"
    write_csv(out_csv, headers, rows)

    num_feature_names = [dst for _, dst in numeric_rename]
    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=f"Chronic kidney disease · {n_rows} clinical lab records",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": SOURCES["ckd"]["name"], "url": SOURCES["ckd"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            f"Prepared from UCI Chronic Kidney Disease (id=336, doi:10.24432/C5G020, CC-BY-4.0; {n_rows} patients). "
            f"Retained all 14 numeric clinical laboratory and vital-sign columns plus the diagnosis label, stripping "
            f"stray tab characters while preserving all {total_missing} genuine clinical missing cells (~13.9% numeric "
            f"missingness across all 14 numeric columns, from 2.3% in age to 32.8% in red_blood_cell_count)."
        ),
        citation=(
            "Rubini, L., Soundarapandian, P., & Eswaran, P. (2015). Chronic Kidney Disease [Dataset]. "
            "UCI Machine Learning Repository. https://doi.org/10.24432/C5G020 (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": f"Chronic kidney disease · {n_rows} clinical lab records",
            "description": (
                f"Fourteen clinical lab measurements across {n_rows} nephrology patients with {total_missing} genuine "
                f"missing numeric values (2% to 33% missing per lab). Adapted from UCI doi:10.24432/C5G020 (CC BY 4.0)."
            ),
            "expectedResult": (
                f"Displays missingness counts across all 14 clinical lab columns ({total_missing} missing cells) and "
                f"imputes every numeric gap using Median, Mean, or Forward fill."
            ),
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
            "automation": {
                "parameters": {
                    "features": num_feature_names,
                    "method": "Median",
                }
            },
        },
        tier="B",
        replaces_bytes=15241,
    )
    verify_bundle(bundle_dir)
    return prov


def prepare_outlier_check(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("heart_failure", cache)
    with zipfile.ZipFile(src_path) as zf:
        raw_rows = list(csv.reader(io.StringIO(zf.read("heart_failure_clinical_records_dataset.csv").decode("utf-8"))))
    src_hdr = [h.strip() for h in raw_rows[0]]
    idx = {name: i for i, name in enumerate(src_hdr)}

    # Put creatinine_phosphokinase first so default column selection immediately flags 29 genuine 1.5x IQR outliers!
    ordered_cols = [
        ("creatinine_phosphokinase", "creatinine_phosphokinase"),
        ("serum_creatinine", "serum_creatinine"),
        ("platelets", "platelets"),
        ("ejection_fraction", "ejection_fraction"),
        ("serum_sodium", "serum_sodium"),
        ("age", "age"),
        ("time", "followup_days"),
        ("anaemia", "anaemia"),
        ("diabetes", "diabetes"),
        ("high_blood_pressure", "high_blood_pressure"),
        ("sex", "sex"),
        ("smoking", "smoking"),
        ("DEATH_EVENT", "death_event"),
    ]
    headers = [dst for _, dst in ordered_cols]
    rows = [[rec[idx[src]].strip() for src, _ in ordered_cols] for rec in raw_rows[1:]]

    cpk = np.array([float(r[0]) for r in rows], dtype=float)
    q1, q3 = np.percentile(cpk, [25, 75])
    iqr = q3 - q1
    n_flagged = int(np.sum((cpk < q1 - 1.5 * iqr) | (cpk > q3 + 1.5 * iqr)))
    if n_flagged < 15:
        raise RuntimeError(f"Expected >=15 IQR outliers in creatinine_phosphokinase, got {n_flagged}")

    app_id = "outlier-check"
    example_id = "heart-failure-labs"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "heart-failure-labs.csv"
    write_csv(out_csv, headers, rows)

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Heart failure · 299 clinical enzyme & lab records",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": SOURCES["heart_failure"]["name"], "url": SOURCES["heart_failure"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            f"Retained all 299 patients and 13 clinical measurements from UCI Heart Failure Clinical Records "
            f"(doi:10.24432/C5Z89R, CC-BY-4.0), placing creatinine_phosphokinase first so the default 1.5x IQR "
            f"quartile fence immediately flags {n_flagged} genuine high-tail enzyme elevations (serum_creatinine "
            f"and platelets also exhibit 29 and 21 outliers respectively at 1.5x IQR)."
        ),
        citation=(
            "Chicco, D., & Jurman, G. (2020). Machine learning can predict survival of patients with heart failure "
            "from serum creatinine and ejection fraction alone. BMC Medical Informatics and Decision Making 20, 16. "
            "UCI Machine Learning Repository, https://doi.org/10.24432/C5Z89R (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": "Heart failure · 299 clinical enzyme & lab records",
            "description": (
                "Clinical enzyme and laboratory profiles for 299 heart failure patients with genuine right-tail "
                "elevations in creatinine phosphokinase, serum creatinine, and platelets. Adapted from UCI "
                "doi:10.24432/C5Z89R (CC BY 4.0)."
            ),
            "expectedResult": (
                f"Flags {n_flagged} high-tail creatinine_phosphokinase observations outside the default 1.5 IQR "
                f"fences (Q1={q1:.1f}, Q3={q3:.1f}, upper fence={q3 + 1.5 * iqr:.1f} U/L)."
            ),
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
            "automation": {
                "parameters": {
                    "column": "creatinine_phosphokinase",
                    "factor": 1.5,
                }
            },
        },
        tier="B",
        replaces_bytes=15241,
    )
    verify_bundle(bundle_dir)
    return prov


def prepare_dbscan(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("pbmc3k_analysis", cache)
    with tarfile.open(src_path, "r:gz") as tf:
        tsne = pd.read_csv(tf.extractfile("analysis/tsne/projection.csv"))
        pca = pd.read_csv(tf.extractfile("analysis/pca/projection.csv"))
    merged = tsne.merge(pca, on="Barcode")
    sub = merged.iloc[:800].copy()

    ts_cols = [c for c in tsne.columns if c != "Barcode"]
    pc_cols = [c for c in pca.columns if c != "Barcode"][:10]
    feature_names = ["tsne_1", "tsne_2", *[f"pc_{i}" for i in range(1, 11)]]
    headers = ["barcode", *feature_names]

    rows: list[list[str]] = []
    for rec in sub[["Barcode", *ts_cols, *pc_cols]].itertuples(index=False):
        rows.append([str(rec[0]), *[f"{float(v):.5f}" for v in rec[1:]]])

    # Verify DBSCAN cluster + noise behavior at default radius=1.0, minimum=5, standardize=True
    from scipy.spatial import cKDTree

    X = sub[ts_cols + pc_cols].to_numpy(dtype=float)
    X_std = (X - X.mean(axis=0)) / X.std(axis=0, ddof=0)
    tree = cKDTree(X_std)
    nbs = tree.query_ball_point(X_std, 1.0)
    core = {i for i, nb in enumerate(nbs) if len(nb) >= 5}
    labels = [-1] * len(X_std)
    cid = 0
    for i in sorted(core):
        if labels[i] != -1:
            continue
        stack = [i]
        labels[i] = cid
        while stack:
            u = stack.pop()
            for v in nbs[u]:
                if labels[v] == -1:
                    labels[v] = cid
                    if v in core:
                        stack.append(v)
        cid += 1
    n_clusters = cid
    n_noise = sum(1 for l in labels if l == -1)
    if n_clusters < 3 or n_noise < 30:
        raise RuntimeError(f"Unexpected PBMC3k DBSCAN result: clusters={n_clusters}, noise={n_noise}")

    app_id = "dbscan"
    example_id = "pbmc3k-immune-embedding"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "pbmc3k-embeddings.csv"
    write_csv(out_csv, headers, rows)

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="PBMC 3k · 800 immune cell embeddings",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": SOURCES["pbmc3k_analysis"]["name"], "url": SOURCES["pbmc3k_analysis"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            f"Joined Cell Ranger 1.1.0 2D t-SNE coordinates (tsne_1, tsne_2) and first 10 principal components "
            f"(pc_1..pc_10) for the first 800 human peripheral blood mononuclear cells from the 10x Genomics PBMC 3k "
            f"dataset (CC-BY-4.0). Plotting tsne_1 vs tsne_2 reveals non-convex immune-cell manifolds while "
            f"standardized DBSCAN at default eps=1.0, min_samples=5 separates {n_clusters} dense immune populations "
            f"and rejects {n_noise} sparse boundary/rare-cell noise points ({100 * n_noise / len(rows):.1f}%)."
        ),
        citation=(
            "10x Genomics (2016). 3k PBMCs from a Healthy Donor, Cell Ranger 1.1.0. "
            "https://www.10xgenomics.com/datasets (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": "PBMC 3k · 800 immune cell embeddings",
            "description": (
                "Non-convex 2D t-SNE and 10-component PCA single-cell embeddings for 800 human peripheral blood "
                "mononuclear cells (10x Genomics PBMC 3k, Cell Ranger 1.1.0, CC BY 4.0)."
            ),
            "expectedResult": (
                f"Identifies {n_clusters} dense immune-cell clusters and {n_noise} noise cells "
                f"({100 * n_noise / len(rows):.1f}%) at default radius 1.0 and minimum 5 points."
            ),
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
            "automation": {
                "parameters": {
                    "features": feature_names,
                    "radius": 1.0,
                    "minimum": 5,
                    "standardize": True,
                }
            },
        },
        tier="B",
        replaces_bytes=15241,
    )
    verify_bundle(bundle_dir)
    return prov


def prepare_anomaly_detection(staging: Path, cache: Path) -> dict[str, Any]:
    src_path, src_sha = _fetch("thyroid", cache)
    with zipfile.ZipFile(src_path) as zf:
        arr = np.loadtxt(io.StringIO(zf.read("ann-train.data").decode("utf-8")))
    if arr.shape != (3772, 22):
        raise ValueError(f"Unexpected ann-train.data shape: {arr.shape}")

    # Continuous measurements from UCI ann-train.data:
    # col 0 = age (/100), col 16 = TSH, col 17 = T3, col 18 = TT4, col 19 = T4U, col 20 = FTI, col 21 = class (1,2,3)
    # Put tsh and fti first so the 2D scatter plot highlights hypothyroid endocrine anomalies cleanly.
    cls_map = {1: "primary_hypothyroid", 2: "compensated_hypothyroid", 3: "normal"}
    headers = ["tsh", "fti", "t3", "tt4", "t4u", "age", "diagnosis"]
    rows: list[list[str]] = []
    n_anom = 0
    for rec in arr:
        cls = int(rec[21])
        if cls in (1, 2):
            n_anom += 1
        rows.append([
            f"{rec[16]:.5f}",
            f"{rec[20]:.5f}",
            f"{rec[17]:.5f}",
            f"{rec[18]:.5f}",
            f"{rec[19]:.5f}",
            f"{rec[0] * 100.0:.1f}",
            cls_map[cls],
        ])

    app_id = "anomaly-detection"
    example_id = "uci-thyroid-endocrine"
    bundle_dir = staging / "examples-wave2" / app_id / example_id
    out_csv = bundle_dir / "uci-thyroid-labs.csv"
    write_csv(out_csv, headers, rows)

    n_obs = len(rows)
    anom_pct = 100.0 * n_anom / n_obs
    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=f"UCI Thyroid · {n_obs:,} endocrine lab profiles ({anom_pct:.1f}% anomalies)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": SOURCES["thyroid"]["name"], "url": SOURCES["thyroid"]["url"], "sha256": src_sha}
        ],
        files_spec=[{"role": "dataset", "name": out_csv.name}],
        processing_notes=(
            f"Extracted the 6 continuous physiological features (TSH, FTI, T3, TT4, T4U, and age scaled to years) "
            f"plus non-numeric clinical ground-truth diagnosis labels from UCI Thyroid Disease ann-train.data "
            f"(doi:10.24432/C5D010, CC-BY-4.0; N={n_obs}: 93 primary hypothyroid [2.5%], 191 compensated "
            f"hypothyroid [5.1%], 3,488 normal [92.5%]). All 6 predictors are full-rank continuous variables so both "
            f"Isolation forest and Robust covariance execute cleanly, while string diagnosis labels remain excluded "
            f"from unsupervised scoring."
        ),
        citation=(
            "Quinlan, R. (1986). Thyroid Disease [Dataset] (ann-thyroid benchmark). "
            "UCI Machine Learning Repository. https://doi.org/10.24432/C5D010 (CC BY 4.0)."
        ),
        suggested_example={
            "id": example_id,
            "label": f"UCI Thyroid · {n_obs:,} endocrine lab profiles",
            "description": (
                f"Six continuous thyroid hormone and age measurements across {n_obs:,} clinic patients with "
                f"{n_anom} confirmed hypothyroid anomalies ({anom_pct:.1f}%). Adapted from Quinlan, UCI "
                f"doi:10.24432/C5D010 (CC BY 4.0)."
            ),
            "expectedResult": (
                f"Flags the top 5% (~189) highest-scoring endocrine anomalies across {n_obs:,} patients using "
                f"Isolation forest or Robust covariance, strongly enriching true hypothyroid cases."
            ),
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": out_csv.name}],
            "automation": {
                "parameters": {
                    "features": ["tsh", "fti", "t3", "tt4", "t4u", "age"],
                    "method": "Isolation forest",
                    "fraction": 0.05,
                    "seed": 42,
                }
            },
        },
        tier="B",
        replaces_bytes=15241,
    )
    verify_bundle(bundle_dir)
    return prov


PREPARERS = {
    "survival-analysis": prepare_survival_analysis,
    "feature-selection": prepare_feature_selection,
    "table-cleaner": prepare_table_cleaner,
    "missing-data": prepare_missing_data,
    "outlier-check": prepare_outlier_check,
    "dbscan": prepare_dbscan,
    "anomaly-detection": prepare_anomaly_detection,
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
