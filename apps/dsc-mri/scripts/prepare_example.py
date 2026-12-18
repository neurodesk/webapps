#!/usr/bin/env python3
"""Prepare lossless 3-slice 4D NIfTI DSC-MRI example slabs from TCIA UPENN-GBM (CC BY 4.0).

Source collection:
  Bakas S, Sako C, Akbari H, et al. The University of Pennsylvania glioblastoma
  (UPenn-GBM) cohort: advanced MRI, clinical, genomics, & radiomics.
  Scientific Data 2022;9:453. doi:10.1038/s41597-022-01560-7
  TCIA Collection DOI: 10.7937/TCIA.709X-DN49 (License: CC BY 4.0)

Usage (inside pinned python:3.12-slim container with pydicom + nibabel + numpy):
  python apps/dsc-mri/scripts/prepare_example.py --work-dir "$TMPDIR/dsc-probe" --out-dir "$TMPDIR/dsc-upload"
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import os
import urllib.request
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom

TCIA_IMAGE_URL = (
    "https://services.cancerimagingarchive.net/nbia-api/services/v1/getImage?SeriesInstanceUID={uid}"
)

EXAMPLES = [
    {
        "id": "upenn-gbm-00006-dsc",
        "subject": "UPENN-GBM-00006",
        "series_uid": "1.3.6.1.4.1.14519.5.2.1.231385959236946824896275049849318988469",
        "zip_name": "upenn00006_dsc.zip",
        "zip_sha256": "8319ee89b0bf7bcac4e41cc65cd8ae90f1842ed01b7b292550aee398ce1c8411",
        "slice_start": 11,
        "slice_end": 14,  # 3 axial slices covering right frontotemporal enhancing ring & bilateral MCA
        "out_name": "upenn_gbm_00006_dsc_3t.nii.gz",
        "preload_note": "SeriesDescription 'ep2d_perf 12 CC BOLUS' (preload status unspecified in DICOM header).",
    },
    {
        "id": "upenn-gbm-00007-dsc",
        "subject": "UPENN-GBM-00007",
        "series_uid": "1.3.6.1.4.1.14519.5.2.1.162288318403921054873895883190927920541",
        "zip_name": "upenn00007_dsc.zip",
        "zip_sha256": "ca83f920f96dbef01750f9260a9a1ce4da93f6b0a70351511bb84c7c11cdf70d",
        "slice_start": 9,
        "slice_end": 12,  # 3 axial slices covering posterior-left lesion & bilateral MCA
        "out_name": "upenn_gbm_00007_dsc_3t_preload.nii.gz",
        "preload_note": "SeriesDescription 'ep2d_perf 3cc pre 12bolus' (3 cc preload + 12 cc bolus).",
    },
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_zip(spec: dict, work_dir: Path) -> Path:
    zpath = work_dir / spec["zip_name"]
    if not zpath.exists():
        url = TCIA_IMAGE_URL.format(uid=spec["series_uid"])
        print(f"Downloading {spec['subject']} from TCIA...")
        urllib.request.urlretrieve(url, zpath)
    got = sha256_file(zpath)
    if got != spec["zip_sha256"]:
        raise RuntimeError(f"SHA-256 mismatch for {zpath}: got {got}, expected {spec['zip_sha256']}")
    return zpath


def convert_slab(spec: dict, work_dir: Path, out_dir: Path) -> dict:
    zpath = ensure_zip(spec, work_dir)
    dcm_dir = work_dir / f"dcm_{spec['id']}"
    if not dcm_dir.exists() or not list(dcm_dir.glob("*.dcm")):
        dcm_dir.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(zpath) as zf:
            zf.extractall(dcm_dir)

    dcms = [pydicom.dcmread(f) for f in sorted(glob.glob(str(dcm_dir / "**/*.dcm"), recursive=True))]
    if not dcms:
        raise RuntimeError(f"No DICOM files found in {dcm_dir}")

    slices_z = sorted({round(float(getattr(d, "SliceLocation", d.ImagePositionPatient[2])), 4) for d in dcms})
    acqs = sorted({int(d.AcquisitionNumber) for d in dcms})
    z_map = {z: i for i, z in enumerate(slices_z)}
    t_map = {a: i for i, a in enumerate(acqs)}

    ds0 = dcms[0]
    rows, cols = int(ds0.Rows), int(ds0.Columns)
    nz_full, nt = len(slices_z), len(acqs)
    vol = np.zeros((cols, rows, nz_full, nt), dtype=np.int16)

    first_t = [d for d in dcms if int(d.AcquisitionNumber) == acqs[0]]
    first_t.sort(key=lambda d: round(float(getattr(d, "SliceLocation", d.ImagePositionPatient[2])), 4))
    iop = [float(x) for x in first_t[0].ImageOrientationPatient]
    row_cos = np.array(iop[:3], dtype=np.float64)
    col_cos = np.array(iop[3:], dtype=np.float64)
    ps = [float(x) for x in first_t[0].PixelSpacing]  # [row_spacing, col_spacing]
    ipp0 = np.array([float(x) for x in first_t[0].ImagePositionPatient], dtype=np.float64)
    ipp1 = np.array([float(x) for x in first_t[-1].ImagePositionPatient], dtype=np.float64)
    slice_step = (ipp1 - ipp0) / max(nz_full - 1, 1)

    lps2ras = np.diag([-1.0, -1.0, 1.0])
    aff = np.eye(4, dtype=np.float64)
    aff[:3, 0] = lps2ras @ (row_cos * ps[1])  # x = DICOM columns (col spacing ps[1])
    aff[:3, 1] = lps2ras @ (col_cos * ps[0])  # y = DICOM rows (row spacing ps[0])
    aff[:3, 2] = lps2ras @ slice_step
    aff[:3, 3] = lps2ras @ ipp0

    for d in dcms:
        zi = z_map[round(float(getattr(d, "SliceLocation", d.ImagePositionPatient[2])), 4)]
        ti = t_map[int(d.AcquisitionNumber)]
        slope = float(getattr(d, "RescaleSlope", 1.0))
        intercept = float(getattr(d, "RescaleIntercept", 0.0))
        px = d.pixel_array.astype(np.float64) * slope + intercept
        if not np.all(px == np.round(px)):
            raise RuntimeError(f"Non-integer pixel values in {spec['subject']}; refusing int16 cast")
        vol[:, :, zi, ti] = np.round(px).astype(np.int16).T

    s0, s1 = spec["slice_start"], spec["slice_end"]
    slab = vol[:, :, s0:s1, :]
    slab_aff = aff.copy()
    slab_aff[:3, 3] = aff[:3, 3] + aff[:3, 2] * s0

    tr_sec = float(ds0.RepetitionTime) / 1000.0
    te_ms = float(ds0.EchoTime)
    fa_deg = float(ds0.FlipAngle)

    img = nib.Nifti1Image(slab, slab_aff)
    img.set_data_dtype(np.int16)
    img.set_qform(slab_aff, code=1)
    img.set_sform(slab_aff, code=1)
    img.header.set_zooms((ps[1], ps[0], float(np.linalg.norm(slice_step)), tr_sec))
    img.header.set_xyzt_units(xyz="mm", t="sec")
    img.header["scl_slope"] = 1.0
    img.header["scl_inter"] = 0.0

    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / spec["out_name"]
    nib.save(img, out_path)

    return {
        "id": spec["id"],
        "subject": spec["subject"],
        "series_uid": spec["series_uid"],
        "series_description": str(getattr(ds0, "SeriesDescription", "")),
        "file": spec["out_name"],
        "shape": list(slab.shape),
        "slices_0based": [s0, s1 - 1],
        "tr_sec": tr_sec,
        "te_ms": te_ms,
        "flip_angle_deg": fa_deg,
        "voxel_mm": [ps[1], ps[0], round(float(np.linalg.norm(slice_step)), 4)],
        "bytes": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
        "preload_note": spec["preload_note"],
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    args = ap.parse_args()

    meta = [convert_slab(spec, args.work_dir, args.out_dir) for spec in EXAMPLES]
    readme = """# DSC-MRI Brain Perfusion Example Datasets (`dsc-mri/examples/`)

Lossless 3-slice axial 4D GRE-EPI DSC-MRI slabs converted from original 3T Siemens TrioTim DICOM series
in the **UPENN-GBM** collection on The Cancer Imaging Archive (TCIA).

- **License:** CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)
- **Collection DOI:** https://doi.org/10.7937/TCIA.709X-DN49
- **Primary Publication:** Bakas S, Sako C, Akbari H, et al. *The University of Pennsylvania glioblastoma
  (UPenn-GBM) cohort: advanced MRI, clinical, genomics, & radiomics.* Scientific Data 2022;9:453.
  https://doi.org/10.1038/s41597-022-01560-7
- **Derivative Preparation:** Converted losslessly (`int16`, exact DICOM intensities, LPS-to-RAS affine with
  `qform_code = sform_code = 1`, `xyzt_units = (mm, sec)`) and cropped along the slice axis (`z`) by
  `apps/dsc-mri/scripts/prepare_example.py`.

## Files

"""
    for m in meta:
        readme += (
            f"- `{m['file']}` ({m['bytes']:,} bytes, SHA-256 `{m['sha256']}`): "
            f"{m['subject']}, SeriesInstanceUID `{m['series_uid']}`, "
            f"shape `{m['shape']}` (0-based slices `{m['slices_0based'][0]}..{m['slices_0based'][1]}`), "
            f"TR = `{m['tr_sec']}` s, TE = `{m['te_ms']}` ms, FA = `{m['flip_angle_deg']}` deg. "
            f"{m['preload_note']}\n"
        )
    (args.out_dir / "README.md").write_text(readme, encoding="utf-8")
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
