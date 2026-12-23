#!/usr/bin/env python3
"""Prepare Wave 2 Tier B dental QA & orthodontic progress example bundles.

Covers:
  - cbct-qa: pylinac CatPhan 604 Varian CBCT phantom (MIT, HU-calibrated CTP404 + CTP486 + slanted-edge MTF)
  - ortho-progress: PMC13801378 (MDPI Dentistry Journal, CC-BY-4.0) 3-visit longitudinal Class III
    cephalometric series (20 standard skeletal, dental, and soft-tissue metrics across Pre-treatment,
    Post-treatment, and Two-year follow-up).
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import numpy as np
import pydicom
from scipy import ndimage

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.examples.wave2.common import (
    default_staging_root,
    fetch_url,
    format_bytes,
    load_verbatim_license,
    save_nifti_deterministic,
    sha256_file,
    verify_bundle,
    write_bundle_metadata,
)

# Pinned upstream sources
CATPHAN604_URL = "https://storage.googleapis.com/pylinac_demo_files/CatPhan604.zip"
PMC13801378_XML_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest/PMC13801378/fullTextXML"

# 20 standard cephalometric metrics extracted verbatim from PMC13801378 Tables 1–3
ORTHO_METRIC_MAP: list[tuple[str, str, str, str]] = [
    ("SNA (°)", "sna", "SNA", "deg"),
    ("SNB (°)", "snb", "SNB", "deg"),
    ("ANB (°)", "anb", "ANB", "deg"),
    ("WITS (mm)", "wits", "Wits appraisal", "mm"),
    ("A to N-perp(FH) (mm)", "a_n_perp", "A to N-perp (FH)", "mm"),
    ("Pog to N-perp(FH) (mm)", "pog_n_perp", "Pog to N-perp (FH)", "mm"),
    ("FMA (°)", "fma", "FMA", "deg"),
    ("Go-Gn to SN (°)", "sn_gogn", "SN-GoGn", "deg"),
    ("SN-GoMe (°)", "sn_gome", "SN-GoMe", "deg"),
    ("Gonial angle (°)", "gonial_angle", "Gonial angle", "deg"),
    ("Bjork sum (°)", "bjork_sum", "Bjork sum", "deg"),
    ("Low ant fac height (mm)", "lafh", "Lower anterior facial height", "mm"),
    ("Post fac height (mm)", "pfh", "Posterior facial height", "mm"),
    ("Ramus height (mm)", "ramus_height", "Ramus height", "mm"),
    ("IMPA (°)", "impa", "IMPA", "deg"),
    ("FMIA (°)", "fmia", "FMIA", "deg"),
    ("Interincisal angle (°)", "interincisal", "Interincisal angle", "deg"),
    ("Overjet (mm)", "overjet", "Overjet", "mm"),
    ("Overbite (mm)", "overbite", "Overbite", "mm"),
    ("Nasolabial angle (°)", "nasolabial", "Nasolabial angle", "deg"),
]


def prepare_cbct_qa(staging_root: Path) -> dict:
    zip_path, zip_sha = fetch_url(CATPHAN604_URL, filename="pylinac_CatPhan604.zip")

    with zipfile.ZipFile(zip_path) as zf:
        ds_list = []
        for fn in zf.namelist():
            if fn.endswith("/"):
                continue
            try:
                ds = pydicom.dcmread(io.BytesIO(zf.read(fn)))
            except (pydicom.errors.InvalidDicomError, OSError):
                ds = None
            if ds is not None and hasattr(ds, "PixelData"):
                ds_list.append(ds)

    ds_list.sort(key=lambda d: float(d.ImagePositionPatient[2]))
    # Keep slices covering CTP486 water-equivalent uniformity (z ~ -75.6 mm) through CTP404 sensitometry (z ~ 0 mm)
    # Slices k=4..54 => 51 slices (z = -83.57 mm to +15.92 mm, dz = 1.9897 mm)
    ds_sub = ds_list[4:55]
    d0 = ds_sub[0]
    dx = float(d0.PixelSpacing[1])
    dy = float(d0.PixelSpacing[0])
    dz = float(ds_sub[1].ImagePositionPatient[2]) - float(d0.ImagePositionPatient[2])
    ox, oy, oz = [float(v) for v in d0.ImagePositionPatient]

    vol_yxz = np.stack(
        [
            np.round(
                d.pixel_array.astype(np.float32) * float(getattr(d, "RescaleSlope", 1.0))
                + float(getattr(d, "RescaleIntercept", 0.0))
            ).astype(np.int16)
            for d in ds_sub
        ],
        axis=-1,
    )
    # Convert LPS (row=Y, col=X, slice=Z) to canonical RAS (+X=Right, +Y=Anterior, +Z=Superior)
    vol_xyz = np.transpose(vol_yxz, (1, 0, 2))
    vol_ras = vol_xyz[::-1, ::-1, :].copy()
    nx, ny, _nz = vol_ras.shape
    rx0 = -(ox + (nx - 1) * dx)
    ry0 = -(oy + (ny - 1) * dy)
    rz0 = oz

    # Crop tightly around the 200 mm CatPhan cylinder with 16 mm air margin (ample clearance for slanted-edge MTF)
    mask_xy = (vol_ras > -400).any(axis=2)
    xs = np.where(mask_xy.any(axis=1))[0]
    ys = np.where(mask_xy.any(axis=0))[0]
    pad_x = round(16.0 / dx)
    pad_y = round(16.0 / dy)
    x0, x1 = max(0, int(xs[0]) - pad_x), min(nx, int(xs[-1]) + pad_x + 1)
    y0, y1 = max(0, int(ys[0]) - pad_y), min(ny, int(ys[-1]) + pad_y + 1)

    crop = vol_ras[x0:x1, y0:y1, :].copy()
    affine = np.array(
        [
            [dx, 0.0, 0.0, rx0 + x0 * dx],
            [0.0, dy, 0.0, ry0 + y0 * dy],
            [0.0, 0.0, dz, rz0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )

    # Locate exact physical center on CTP404 sensitometry slice (z ≈ 0.0 mm)
    k404 = round((0.0 - affine[2, 3]) / affine[2, 2])
    z404 = round(float(affine[2, 3] + k404 * affine[2, 2]), 2)
    sl404 = crop[:, :, k404]
    cx_v, cy_v = ndimage.center_of_mass(sl404 > -400)
    cx_mm = round(float(affine[0, 3] + cx_v * dx), 2)
    cy_mm = round(float(affine[1, 3] + cy_v * dy), 2)

    # Uniformity slice in CTP486 water-equivalent module (z ≈ -75.6 mm)
    k_uni = 4
    z_uni = round(float(affine[2, 3] + k_uni * affine[2, 2]), 2)

    # CatPhan 604 CTP404 sensitometry inserts at radius 58.5 mm around phantom axis
    insert_specs = [
        ("Air", 90, -1000),
        ("PMP", 60, -196),
        ("LDPE", 0, -104),
        ("Polystyrene", 300, -35),
        ("Acrylic", 240, 120),
        ("Bone20", 210, 237),
        ("Delrin", 180, 340),
        ("Bone50", 30, 725),
        ("Teflon", 120, 990),
    ]
    inserts = []
    for name, deg, nominal_hu in insert_specs:
        rad = np.deg2rad(deg)
        wx = round(cx_mm + 58.5 * float(np.cos(rad)), 2)
        wy = round(cy_mm + 58.5 * float(np.sin(rad)), 2)
        inserts.append({"name": name, "center": [wx, wy, z404], "radius": 5.0, "nominalHu": nominal_hu})

    # Slanted-edge MTF ROI on the uniform CTP486 outer acrylic-to-air boundary (~10 deg off +X axis)
    # Over a 13 mm tangent span on R=100.2 mm cylinder, chord sagitta is 0.21 mm (< 0.42 px).
    protocol = {
        "name": "pylinac CatPhan 604 · Varian OBI CBCT (HU calibrated)",
        "intensityUnit": "HU",
        "mtfRoi": {
            "xMin": round(cx_mm + 90.5, 1),
            "xMax": round(cx_mm + 108.5, 1),
            "yMin": round(cy_mm + 11.0, 1),
            "yMax": round(cy_mm + 24.0, 1),
            "zMin": round(z_uni - 4.0, 1),
            "zMax": round(z_uni + 4.0, 1),
        },
        "inserts": inserts,
        "backgroundRoi": {"center": [cx_mm, cy_mm, z404], "radius": 8.0, "zHalfSpanMm": 3.0, "nominalHu": None},
        "uniformityRoi": {
            "centerXy": [cx_mm, cy_mm],
            "z": z_uni,
            "centerRadiusMm": 8.0,
            "rimOffsetMm": 60.0,
            "rimRadiusMm": 6.0,
        },
    }

    app_id = "cbct-qa"
    example_id = "pylinac-catphan604"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    out_name = "catphan604-varian-hu.nii.gz"
    out_path = bundle_dir / out_name
    nbytes, sha = save_nifti_deterministic(out_path, crop, affine, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "CatPhan 604 · HU-calibrated CBCT (pylinac)",
        "description": (
            "HU-calibrated Varian CBCT scan of a physical CatPhan 604 phantom from pylinac demo data "
            "(MIT license), cropped to CTP486 uniformity and CTP404 sensitometry modules "
            f"({crop.shape[0]}×{crop.shape[1]}×{crop.shape[2]} @ {dx:.3f}×{dy:.3f}×{dz:.3f} mm RAS)."
        ),
        "expectedResult": (
            "Measures nine CTP404 sensitometry inserts (-1000 to +990 nominal HU) with HU linearity (R² > 0.997), "
            "CTP486 water-equivalent uniformity/cupping/noise, and Samei (1998) presampled slanted-edge MTF."
        ),
        "license": "MIT",
        "source": "https://github.com/jrkerns/pylinac",
        "files": [
            {
                "role": "phantom",
                "name": out_name,
                "bytes": nbytes,
                "sha256": sha,
            }
        ],
        "automation": {
            "parameters": {
                "binWidthMm": 0.1,
                "protocolJson": json.dumps(protocol, separators=(",", ":")),
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="CatPhan 604 · HU-calibrated CBCT phantom (pylinac)",
        license_spdx="MIT",
        upstream_sources=[
            {
                "name": "pylinac CatPhan604 demo DICOM ZIP",
                "url": CATPHAN604_URL,
                "sha256": zip_sha,
                "license": "MIT",
                "project": "https://github.com/jrkerns/pylinac",
            }
        ],
        files_spec=[{"role": "phantom", "name": out_name}],
        processing_notes=(
            f"Decoded 51 axial DICOM slices (k=4..54, z={affine[2,3]:.2f}..{affine[2,3]+(crop.shape[2]-1)*dz:.2f} mm) "
            "from pylinac CatPhan604.zip, applied DICOM RescaleSlope/RescaleIntercept (HU), reoriented LPS to "
            f"canonical RAS, cropped XY with 16 mm air margin around the 200 mm cylinder to {crop.shape}, "
            "scrubbed all DICOM/NIfTI free-text metadata, and wrote deterministic gzip int16 NIfTI-1."
        ),
        citation="Kerns, J. R. (2023). pylinac: Radiotherapy QA Analysis in Python (CatPhan 604 demo dataset, MIT License). https://github.com/jrkerns/pylinac",
        license_text=load_verbatim_license("pylinac-MIT.txt"),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=14195094,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(nbytes)} ({crop.shape}) sha256={sha[:12]}...", flush=True)
    return prov


def _clean_text(el: ET.Element | None) -> str:
    if el is None:
        return ""
    return re.sub(r"\s+", " ", "".join(el.itertext())).strip()


def _parse_float(raw: str) -> float:
    cleaned = raw.replace("−", "-").replace("–", "-").replace("°", "").strip()
    return float(cleaned)


def prepare_ortho_progress(staging_root: Path) -> dict:
    xml_path, xml_sha = fetch_url(PMC13801378_XML_URL, filename="PMC13801378_fullTextXML.xml")
    root = ET.fromstring(xml_path.read_bytes())

    article_title = _clean_text(root.find(".//article-title"))
    pub_year = _clean_text(root.find(".//pub-date/year")) or "2026"
    doi_el = root.find(".//article-id[@pub-id-type='doi']")
    doi = _clean_text(doi_el) or "10.3390/dj14110714"
    authors = []
    for c in root.findall(".//contrib[@contrib-type='author']/name"):
        sn = _clean_text(c.find("surname"))
        gn = _clean_text(c.find("given-names"))
        if sn:
            authors.append(f"{sn} {gn}".strip())

    # Parse Tables 1, 2, 3 (Pre-treatment, Post-treatment, Two-year follow-up)
    tables = root.findall(".//table-wrap")
    visit_specs = [
        (0, "01-pretreatment.csv", "Pre-treatment"),
        (1, "02-posttreatment.csv", "Post-treatment"),
        (2, "03-two-year-followup.csv", "Two-year follow-up"),
    ]
    visit_data: list[tuple[str, str, dict[str, float]]] = []
    for tbl_idx, fname, visit_label in visit_specs:
        tw = tables[tbl_idx]
        parsed: dict[str, float] = {}
        for tr in tw.findall(".//tr"):
            cells = [_clean_text(c) for c in tr.findall("./*")]
            if len(cells) >= 4:
                parsed[cells[0]] = cells[3]
        vals: dict[str, float] = {}
        for src_key, mid, _label, _unit in ORTHO_METRIC_MAP:
            if src_key not in parsed:
                raise KeyError(f"Expected row {src_key!r} missing in PMC13801378 table {tbl_idx + 1}")
            vals[mid] = _parse_float(parsed[src_key])
        visit_data.append((fname, visit_label, vals))

    app_id = "ortho-progress"
    example_id = "class3-longitudinal-ceph"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    files_spec = []
    suggested_files = []
    for fname, _visit_label, vals in visit_data:
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\n")
        writer.writerow(["id", "label", "value", "unit", "status"])
        for _src_key, mid, label, unit in ORTHO_METRIC_MAP:
            writer.writerow([mid, label, f"{vals[mid]:.1f}", unit, "ok"])
        fpath = bundle_dir / fname
        fpath.write_text(buf.getvalue(), encoding="utf-8")
        fbytes = fpath.stat().st_size
        fsha = sha256_file(fpath)
        files_spec.append({"role": "tables", "name": fname})
        suggested_files.append({"role": "tables", "name": fname, "bytes": fbytes, "sha256": fsha})

    author_str = ", ".join(authors[:4]) + (" et al." if len(authors) > 4 else "")
    citation = f"{author_str} ({pub_year}). {article_title}. Dentistry Journal, doi:{doi} (PMC13801378, CC BY 4.0)."

    suggested = {
        "id": example_id,
        "label": "Longitudinal Class III cephalometry · 3 visits (20 metrics)",
        "description": (
            f"Twenty standard skeletal, dental, and soft-tissue cephalometric measurements across "
            f"pre-treatment, post-treatment, and 2-year follow-up visits from a single published skeletal Class III "
            f"case report ({author_str}, Dentistry Journal {pub_year}, doi:{doi}, CC BY 4.0)."
        ),
        "expectedResult": (
            "Compares 20 longitudinal metrics across 3 visits with interactive trajectory plotting: "
            "ANB improves from -8.2° to +2.1° (+1.1° at 2-year follow-up) and Wits from -7.5 mm to +0.8 mm (+0.4 mm)."
        ),
        "license": "CC-BY-4.0",
        "source": f"https://doi.org/{doi}",
        "files": suggested_files,
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Longitudinal Class III orthodontic cephalometry (3 visits, 20 metrics)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "PMC13801378 JATS XML (Tables 1–3)",
                "url": PMC13801378_XML_URL,
                "sha256": xml_sha,
                "license": "CC-BY-4.0",
                "doi": f"https://doi.org/{doi}",
            }
        ],
        files_spec=files_spec,
        processing_notes=(
            "Extracted 20 standard orthodontic cephalometric measurements verbatim from Tables 1 (Pre-treatment), "
            "2 (Post-treatment), and 3 (Two-year follow-up) of PMC13801378 JATS XML into three visit CSVs "
            "(id, label, value, unit, status) compatible with ortho-progress."
        ),
        citation=citation,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=332,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {len(files_spec)} CSVs ({prov['totalBytes']} B)", flush=True)
    return prov


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=default_staging_root())
    parser.add_argument("--only", choices=["cbct-qa", "ortho-progress"])
    args = parser.parse_args()

    if args.only in (None, "cbct-qa"):
        prepare_cbct_qa(args.staging)
    if args.only in (None, "ortho-progress"):
        prepare_ortho_progress(args.staging)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
