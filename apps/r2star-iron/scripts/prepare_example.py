#!/usr/bin/env python3
"""Prepare deterministic, PII-scrubbed 4D NIfTI examples for r2star-iron.

Sources (both CC BY 4.0):
  1. Zenodo 4762501 (10.5281/zenodo.4762501) — Alexander James Daniel (UKRIN-MAPS)
     Siemens Prisma 2.89T (3T) breath-hold coronal abdomen, 12 nominal in-phase echoes
     (4.61 .. 55.32 ms). Stacked losslessly into int16 4D NIfTI (128x128x5x12).
  2. Zenodo 10868361 (10.5281/zenodo.10868361) — Ben Tatman (qsgrc community)
     Siemens Prisma_fit 3T 12-vial NiCl2/FeCl3 phantom, 11 echoes (4 .. 24 ms).
     Converted losslessly from DICOM to int16 4D NIfTI (128x128x1x11) with exact
     LPS->RAS affine (det = +5.722045898 mm^3) and fresh scrubbed header.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom

ZENODO_4762501_MD5 = "f3378e0f1b93e302b6d6fba29bdb7e73"
ZENODO_10868361_MD5 = "f387357a0b4024ca62e979203eff9def"


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_deterministic_nii_gz(img: nib.Nifti1Image, out_path: Path) -> None:
    """Write a deterministic gzipped NIfTI-1 file (mtime=0, no filename)."""
    raw_buf = io.BytesIO()
    file_map = img.make_file_map({"image": raw_buf, "header": raw_buf})
    img.to_file_map(file_map)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as raw_out:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_out, mtime=0, compresslevel=9) as gz:
            gz.write(raw_buf.getvalue())


def prepare_abdomen(src_zip: Path, out_path: Path) -> dict:
    actual_md5 = md5_file(src_zip)
    if actual_md5 != ZENODO_4762501_MD5:
        raise ValueError(f"4762501 MD5 mismatch: got {actual_md5}, expected {ZENODO_4762501_MD5}")

    with zipfile.ZipFile(src_zip) as zf:
        names = zf.namelist()
        nii_names = sorted(
            [n for n in names if n.endswith(".nii.gz")],
            key=lambda s: int(s.split("_e")[1].split(".")[0]),
        )
        json_names = sorted(
            [n for n in names if n.endswith(".json")],
            key=lambda s: int(s.split("_e")[1].split(".")[0]),
        )
        if len(nii_names) != 12 or len(json_names) != 12:
            raise ValueError(f"Expected 12 echoes, found {len(nii_names)} NIfTIs / {len(json_names)} JSONs")

        vols = []
        tes_ms = []
        ref_affine = None
        ref_sform_code = None
        ref_qform_code = None
        ref_qform = None
        for nn, jn in zip(nii_names, json_names):
            meta = json.loads(zf.read(jn))
            tes_ms.append(round(float(meta["EchoTime"]) * 1000.0, 4))
            raw = gzip.decompress(zf.read(nn))
            fh = nib.FileHolder(fileobj=io.BytesIO(raw))
            img = nib.Nifti1Image.from_file_map({"header": fh, "image": fh})
            data = np.asarray(img.dataobj)
            if data.dtype != np.int16:
                raise ValueError(f"Expected int16 in {nn}, got {data.dtype}")
            if ref_affine is None:
                ref_affine = img.affine.copy()
                ref_sform_code = int(img.header["sform_code"])
                ref_qform_code = int(img.header["qform_code"])
                ref_qform = img.get_qform()
            else:
                if not np.allclose(img.affine, ref_affine, atol=1e-6):
                    raise ValueError(f"Affine mismatch across echoes in {nn}")
            vols.append(data)

    arr4d = np.stack(vols, axis=-1).astype(np.int16)
    hdr = nib.Nifti1Header()
    hdr.set_data_dtype(np.int16)
    hdr.set_xyzt_units(xyz="mm", t="sec")
    hdr["scl_slope"] = 1.0
    hdr["scl_inter"] = 0.0
    hdr["descrip"] = b""
    hdr["aux_file"] = b""
    out_img = nib.Nifti1Image(arr4d, ref_affine, header=hdr)
    out_img.set_sform(ref_affine, code=ref_sform_code)
    out_img.set_qform(ref_qform, code=ref_qform_code)
    # Reset pixdim[4] so TR is never mistaken for echo spacing
    out_img.header["pixdim"][4] = 0.0
    write_deterministic_nii_gz(out_img, out_path)

    return {
        "file": out_path.name,
        "shape": list(arr4d.shape),
        "dtype": str(arr4d.dtype),
        "echo_times_ms": tes_ms,
        "bytes": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
    }


def prepare_phantom(src_zip: Path, out_path: Path) -> dict:
    actual_md5 = md5_file(src_zip)
    if actual_md5 != ZENODO_10868361_MD5:
        raise ValueError(f"10868361 MD5 mismatch: got {actual_md5}, expected {ZENODO_10868361_MD5}")

    dcms = []
    with zipfile.ZipFile(src_zip) as zf:
        for dn in sorted(zf.namelist()):
            if dn.endswith("/") or "__MACOSX" in dn:
                continue
            try:
                ds = pydicom.dcmread(io.BytesIO(zf.read(dn)))
                if hasattr(ds, "pixel_array"):
                    dcms.append((float(ds.EchoTime), ds))
            except Exception:
                continue

    dcms.sort(key=lambda item: item[0])
    if len(dcms) != 11:
        raise ValueError(f"Expected 11 DICOM echoes, found {len(dcms)}")

    ds0 = dcms[0][1]
    iop = np.array([float(v) for v in ds0.ImageOrientationPatient], dtype=np.float64)
    ipp = np.array([float(v) for v in ds0.ImagePositionPatient], dtype=np.float64)
    dr = float(ds0.PixelSpacing[0])  # spacing between rows (axis 1 in NIfTI)
    dc = float(ds0.PixelSpacing[1])  # spacing between columns (axis 0 in NIfTI)
    dz = float(ds0.SliceThickness)

    for te, ds in dcms[1:]:
        if not np.allclose([float(v) for v in ds.ImageOrientationPatient], iop, atol=1e-6):
            raise ValueError(f"IOP mismatch at TE={te}")
        if not np.allclose([float(v) for v in ds.ImagePositionPatient], ipp, atol=1e-6):
            raise ValueError(f"IPP mismatch at TE={te}")

    row_cos = iop[:3]  # direction of increasing column index (NIfTI axis 0)
    col_cos = iop[3:]  # direction of increasing row index (NIfTI axis 1)
    slc_cos = np.cross(row_cos, col_cos)
    lps2ras = np.diag([-1.0, -1.0, 1.0])

    affine = np.eye(4, dtype=np.float64)
    affine[:3, 0] = lps2ras @ (row_cos * dc)
    affine[:3, 1] = lps2ras @ (col_cos * dr)
    affine[:3, 2] = lps2ras @ (slc_cos * dz)
    affine[:3, 3] = lps2ras @ ipp

    pix = np.stack([d[1].pixel_array for d in dcms], axis=-1)  # (R, C, E)
    if pix.min() < 0 or pix.max() > 32767:
        raise ValueError(f"Phantom pixels out of lossless int16 range: [{pix.min()}, {pix.max()}]")
    # output[x, y, 0, e] = pixel_array[y, x, e]
    arr4d = np.transpose(pix, (1, 0, 2))[:, :, np.newaxis, :].astype(np.int16)

    hdr = nib.Nifti1Header()
    hdr.set_data_dtype(np.int16)
    hdr.set_xyzt_units(xyz="mm", t="sec")
    hdr["scl_slope"] = 1.0
    hdr["scl_inter"] = 0.0
    hdr["descrip"] = b""
    hdr["aux_file"] = b""
    out_img = nib.Nifti1Image(arr4d, affine, header=hdr)
    out_img.set_sform(affine, code=1)
    out_img.set_qform(affine, code=1)
    out_img.header["pixdim"][4] = 0.0
    write_deterministic_nii_gz(out_img, out_path)

    return {
        "file": out_path.name,
        "shape": list(arr4d.shape),
        "dtype": str(arr4d.dtype),
        "echo_times_ms": [round(d[0], 4) for d in dcms],
        "affine_det": float(np.linalg.det(affine[:3, :3])),
        "bytes": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare r2star-iron example NIfTI volumes")
    parser.add_argument("--abdomen-zip", type=Path, required=True)
    parser.add_argument("--phantom-zip", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    summary = {
        "abdomen": prepare_abdomen(args.abdomen_zip, out_dir / "abdomen_inphase_3t_12echo.nii.gz"),
        "phantom": prepare_phantom(args.phantom_zip, out_dir / "iron_fecl3_vials_3t_11echo.nii.gz"),
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
