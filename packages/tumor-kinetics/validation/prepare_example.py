#!/usr/bin/env python3
"""Deterministic builder for the tumor-kinetics Hugging Face example assets.

Source dataset:
  PROTEAS Longitudinal Brain Metastases MRI Dataset (Flouri et al.)
  Zenodo concept DOI: 10.5281/zenodo.15499111
  Zenodo version DOI: 10.5281/zenodo.23171182 (CC BY 4.0)
  Companion paper: Flouri et al., Scientific Data (2025), 10.1038/s41597-025-06131-0

Outputs (written into --out-dir):
  - proteas_p17a_masks_4d.nii.gz       (240x240x155x5 uint8, lossless stack of baseline..fu4 masks)
  - proteas_p17a_t1c_baseline.nii.gz   (240x240x155 int16, skull-stripped baseline T1c)
  - proteas_p08_masks_4d.nii.gz        (240x240x155x5 uint8, lossless stack of baseline..fu4 masks)
  - proteas_p08_t1c_baseline.nii.gz    (240x240x155 int16, skull-stripped baseline T1c)
  - LICENSE-CC-BY-4.0.txt              (CC BY 4.0 license & attribution notice)
  - PROVENANCE.md                      (exact source checksums, dates, and header modifications)
"""

from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import io
import json
import os
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np

ZENODO_RECORD = "23171182"
ZENODO_CONCEPT_DOI = "10.5281/zenodo.15499111"
ZENODO_VERSION_DOI = "10.5281/zenodo.23171182"
PAPER_DOI = "10.1038/s41597-025-06131-0"

PINNED_SOURCES = {
    "P17a.zip": {
        "url": f"https://zenodo.org/api/records/{ZENODO_RECORD}/files/P17a.zip/content",
        "sha256": "1a776b528c60a7a49924c7bf1c59eedc93c37e6e0083c0d8f16ddb2932daf0f4",
    },
    "P08.zip": {
        "url": f"https://zenodo.org/api/records/{ZENODO_RECORD}/files/P08.zip/content",
        "sha256": "6e6f559840766dd10af8ce6f20a94747f20319537ee3f568a68eba578e093e7b",
    },
    "PROTEAS-Clinical_and_demographic_data.xlsx": {
        "url": f"https://zenodo.org/api/records/{ZENODO_RECORD}/files/PROTEAS-Clinical_and_demographic_data.xlsx/content",
        "sha256": "24bcef3cec078f5e9e4c11e7f3ac735bae06f56a24a776b8d7de4f5fba537fcd",
    },
    "PROTEAS-MRI_radiomics_data.xlsx": {
        "url": f"https://zenodo.org/api/records/{ZENODO_RECORD}/files/PROTEAS-MRI_radiomics_data.xlsx/content",
        "sha256": "607632288a555ca7a6b1e876c41c521ba4f5f20fbb5b97cccd4996c5d785f73c",
    },
}

CASES = [
    {
        "pid": "P17a",
        "slug": "proteas_p17a",
        "archive": "P17a.zip",
        "timepoints": ["baseline", "fu1", "fu2", "fu3", "fu4"],
        "expected_days": [0, 52, 140, 233, 322],
        "description": "Enlarging cerebellar breast-cancer brain metastasis after FSRT (5 visits over 322 days)",
    },
    {
        "pid": "P08",
        "slug": "proteas_p08",
        "archive": "P08.zip",
        "timepoints": ["baseline", "fu1", "fu2", "fu3", "fu4"],
        "expected_days": [0, 48, 105, 193, 329],
        "description": "Multi-lesion NSCLC brain metastases regressing after SRS (5 visits over 329 days)",
    },
]

LICENSE_TEXT = """Creative Commons Attribution 4.0 International (CC BY 4.0)

Source Dataset:
  PROTEAS Longitudinal Brain Metastases MRI Dataset
  Creators: Dimitra Flouri, Christos-Panagiotis Papanikas, Georgios C. Manikis,
            Eleftherios Ioannou, Georgia Karaoli, Elisavet Papageorgiou, et al.
  Zenodo Concept DOI: https://doi.org/10.5281/zenodo.15499111
  Zenodo Record DOI:  https://doi.org/10.5281/zenodo.23171182
  Bioethics Approval: Cyprus National Bioethics Committee (EEBK/ΕΠ/2021/72)
  Companion Article:  Flouri et al., Scientific Data (2025),
                      https://doi.org/10.1038/s41597-025-06131-0

License URL:
  https://creativecommons.org/licenses/by/4.0/legalcode

Summary of Modifications (per CC BY 4.0 Section 3(a)(1)(B)):
  - Extracted the 5 co-registered skull-stripped BraTS-space segmentation NIfTIs
    (baseline, fu1, fu2, fu3, fu4) for subjects P17a and P08 and stacked them
    losslessly along axis 4 into uint8 4D NIfTI volumes without resampling or
    altering any voxel label value.
  - Extracted each subject's skull-stripped baseline BraTS-space T1c NIfTI
    losslessly as int16 without altering any voxel intensity.
  - Reconstructed coded qform from the verified sform (sform_code = qform_code = 1),
    set xyzt_units = 10 (mm + s), scrubbed NIfTI free-text header fields
    (descrip, aux_file, db_name, intent_name), and wrote fresh deterministic gzip
    streams (empty filename, mtime = 0).
  - Published only elapsed days relative to baseline (no calendar dates).
"""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_excel_date(raw: str) -> datetime.date | None:
    s = raw.strip()
    if not s or s.upper() == "N/A":
        return None
    if s.isdigit():
        return datetime.date(1899, 12, 30) + datetime.timedelta(days=int(s))
    for fmt in ("%d/%m/%Y", "%Y-%m-%d", "%m/%d/%Y", "%d.%m.%Y"):
        try:
            return datetime.datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def verify_clinical_days(xlsx_path: Path, pid: str, expected_days: list[int]) -> list[int]:
    ns = {"a": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with zipfile.ZipFile(xlsx_path) as zf:
        sst: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.findall("a:si", ns):
                sst.append("".join(t.text or "" for t in si.findall(".//a:t", ns)))
        sheet = ET.fromstring(zf.read("xl/worksheets/sheet1.xml"))
        for row in sheet.findall(".//a:row", ns)[2:]:
            cells = {}
            for c in row.findall("a:c", ns):
                col = "".join(ch for ch in (c.get("r") or "") if ch.isalpha())
                v = c.find("a:v", ns)
                if v is None:
                    val = ""
                elif c.get("t") == "s":
                    val = sst[int(v.text)]
                else:
                    val = v.text or ""
                cells[col] = val
            if cells.get("A", "").strip() == pid:
                d0 = parse_excel_date(cells.get("C", ""))
                assert d0 is not None, f"Missing baseline date for {pid}"
                days = []
                for col in ("C", "D", "E", "F", "G", "H"):
                    d = parse_excel_date(cells.get(col, ""))
                    if d is not None:
                        days.append((d - d0).days)
                assert days == expected_days, f"{pid} days mismatch: {days} vs {expected_days}"
                return days
    raise KeyError(f"Subject {pid} not found in {xlsx_path}")


def read_nii_from_zip(zf: zipfile.ZipFile, member: str) -> nib.Nifti1Image:
    raw = zf.read(member)
    fh = nib.FileHolder(fileobj=gzip.GzipFile(fileobj=io.BytesIO(raw)))
    return nib.Nifti1Image.from_file_map({"header": fh, "image": fh})


def write_deterministic_nii_gz(data: np.ndarray, affine: np.ndarray, out_path: Path, is_4d: bool) -> str:
    hdr = nib.Nifti1Header()
    hdr.set_data_dtype(data.dtype)
    hdr.set_data_shape(data.shape)
    zooms = tuple(float(np.linalg.norm(affine[:3, i])) for i in range(3))
    if is_4d:
        hdr.set_zooms(zooms + (1.0,))
        hdr.set_xyzt_units("mm", "sec")
    else:
        hdr.set_zooms(zooms)
        hdr.set_xyzt_units("mm", "unknown")
    hdr.set_sform(affine, code=1)
    hdr.set_qform(affine, code=1)
    hdr["scl_slope"] = 1.0
    hdr["scl_inter"] = 0.0
    for field in ("descrip", "aux_file", "db_name", "intent_name"):
        hdr[field] = b""
    img = nib.Nifti1Image(data, affine, header=hdr)
    raw_bytes = img.to_bytes()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as f_out:
        with gzip.GzipFile(filename="", mode="wb", fileobj=f_out, compresslevel=9, mtime=0) as gz:
            gz.write(raw_bytes)
    return sha256_file(out_path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build deterministic tumor-kinetics examples from PROTEAS CC BY 4.0.")
    parser.add_argument("--source-dir", type=Path, required=True, help="Directory holding pinned PROTEAS Zenodo files.")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for prepared examples.")
    args = parser.parse_args()

    # Verify all 4 pinned source files
    for fname, spec in PINNED_SOURCES.items():
        candidates = [args.source_dir / fname, args.source_dir / "archives" / fname]
        found = next((p for p in candidates if p.is_file()), None)
        if found is None:
            raise FileNotFoundError(f"Missing pinned source file {fname} under {args.source_dir}")
        actual = sha256_file(found)
        if actual != spec["sha256"]:
            raise ValueError(f"SHA-256 mismatch for {fname}: got {actual}, expected {spec['sha256']}")

    clinical_path = next(
        p for p in (
            args.source_dir / "PROTEAS-Clinical_and_demographic_data.xlsx",
            args.source_dir / "archives" / "PROTEAS-Clinical_and_demographic_data.xlsx",
        )
        if p.is_file()
    )

    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest_rows = []

    for case in CASES:
        pid = case["pid"]
        days = verify_clinical_days(clinical_path, pid, case["expected_days"])
        zip_path = next(
            p for p in (args.source_dir / case["archive"], args.source_dir / "archives" / case["archive"])
            if p.is_file()
        )
        with zipfile.ZipFile(zip_path) as zf:
            mask_frames = []
            ref_aff = None
            ref_shape = None
            for tp in case["timepoints"]:
                m_img = read_nii_from_zip(zf, f"{pid}/tumor_segmentation/{pid}_tumor_mask_{tp}.nii.gz")
                m_arr = np.asarray(m_img.dataobj)
                assert np.all(np.isfinite(m_arr)) and np.all(m_arr == np.rint(m_arr)), f"Non-integer mask {pid}/{tp}"
                m_u8 = np.rint(m_arr).astype(np.uint8)
                aff = np.asarray(m_img.affine, dtype=np.float64)
                if ref_aff is None:
                    ref_aff = aff
                    ref_shape = m_u8.shape
                else:
                    assert m_u8.shape == ref_shape, f"Shape mismatch {pid}/{tp}"
                    assert np.allclose(aff, ref_aff, atol=1e-5), f"Affine mismatch {pid}/{tp}"
                mask_frames.append(m_u8)

            stack_4d = np.stack(mask_frames, axis=3)
            t1c_img = read_nii_from_zip(zf, f"{pid}/BraTS/baseline/t1c.nii.gz")
            t1c_arr = np.asarray(t1c_img.dataobj)
            assert t1c_arr.shape == ref_shape, f"T1c shape mismatch {pid}"
            assert np.allclose(t1c_img.affine, ref_aff, atol=1e-5), f"T1c affine mismatch {pid}"
            assert np.all(t1c_arr == np.rint(t1c_arr)), f"Non-integer T1c {pid}"
            t1c_i16 = np.rint(t1c_arr).astype(np.int16)

        mask_out = out_dir / f"{case['slug']}_masks_4d.nii.gz"
        t1c_out = out_dir / f"{case['slug']}_t1c_baseline.nii.gz"
        mask_sha = write_deterministic_nii_gz(stack_4d, ref_aff, mask_out, is_4d=True)
        t1c_sha = write_deterministic_nii_gz(t1c_i16, ref_aff, t1c_out, is_4d=False)

        manifest_rows.append(
            {
                "pid": pid,
                "days": days,
                "mask_file": mask_out.name,
                "mask_bytes": mask_out.stat().st_size,
                "mask_sha256": mask_sha,
                "t1c_file": t1c_out.name,
                "t1c_bytes": t1c_out.stat().st_size,
                "t1c_sha256": t1c_sha,
            }
        )

    (out_dir / "LICENSE-CC-BY-4.0.txt").write_text(LICENSE_TEXT, encoding="utf-8")

    prov_lines = [
        "# Provenance — `tumor-kinetics` Example Assets",
        "",
        f"- **Source dataset:** PROTEAS Longitudinal Brain Metastases MRI Dataset (Flouri et al.)",
        f"- **Zenodo concept DOI:** `{ZENODO_CONCEPT_DOI}`",
        f"- **Zenodo version DOI:** `{ZENODO_VERSION_DOI}` (license: **CC BY 4.0**)",
        f"- **Companion publication:** Flouri et al., *Scientific Data* (2025), DOI `{PAPER_DOI}` (no article text or figures reused)",
        f"- **Bioethics approval:** Cyprus National Bioethics Committee (`EEBK/ΕΠ/2021/72`)",
        "",
        "## Pinned Upstream Source Checksums (SHA-256)",
        "",
    ]
    for fname, spec in PINNED_SOURCES.items():
        prov_lines.append(f"- `{fname}`: `{spec['sha256']}`")
    prov_lines += [
        "",
        "## Generated Example Files",
        "",
        "All volumes retain verbatim voxel values from the source BraTS-registered skull-stripped NIfTIs (`240×240×155`, `1.0×1.0×1.0 mm`), with coded `qform` reconstructed from `sform`, `xyzt_units = 10` (4D masks) / `2` (3D T1c), scrubbed free-text header fields, and deterministic gzip headers (`filename=''`, `mtime=0`). Only elapsed days relative to baseline are published.",
        "",
    ]
    for row in manifest_rows:
        prov_lines.append(
            f"- **{row['pid']}** (elapsed days `{row['days']}`): "
            f"`{row['mask_file']}` ({row['mask_bytes']} B, SHA-256 `{row['mask_sha256']}`), "
            f"`{row['t1c_file']}` ({row['t1c_bytes']} B, SHA-256 `{row['t1c_sha256']}`)"
        )
    (out_dir / "PROVENANCE.md").write_text("\n".join(prov_lines) + "\n", encoding="utf-8")
    print(json.dumps(manifest_rows, indent=2))


if __name__ == "__main__":
    main()
