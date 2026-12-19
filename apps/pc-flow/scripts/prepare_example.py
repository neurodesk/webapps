#!/usr/bin/env python3
"""Prepare deterministic, header-scrubbed NIfTI examples for apps/pc-flow.

Source dataset:
  MarkVestergaard/PCMCalculator (MIT License)
  Commit: 4e47bff20d0a7818a7d0402bf2b54ac148a57ab8
  Files: Test/Input/PCMTest_ph.nii, Test/Input/PCMTest_mod.nii,
         Test/Output/PCMTest_ph_Flow_data_ROIs.nii

Modifications documented per MIT license & repository provenance standards:
  1. Scrubbed NIfTI `descrip` headers and wrote deterministic gzip (`mtime=0`).
  2. Converted `PCMTest_ph_Flow_data_ROIs.nii` from float32 (`xyzt_units=0`,
     `sform_code=2`) to lossless binary uint8 (`xyzt_units=10`, `sform_code=1`)
     sharing the exact affine of `PCMTest_ph.nii`.
  3. Kept velocity (`cm/s`) and modulus float32 voxel arrays bit-identical.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path

import nibabel as nib
import numpy as np


def write_deterministic_nii_gz(img: nib.Nifti1Image, out_path: Path) -> dict:
    raw = io.BytesIO()
    img.to_file_map({"image": nib.fileholders.FileHolder(fileobj=raw)})
    raw_bytes = raw.getvalue()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as fh:
        with gzip.GzipFile(filename="", mode="wb", fileobj=fh, mtime=0, compresslevel=9) as gz:
            gz.write(raw_bytes)
    data = out_path.read_bytes()
    return {
        "name": out_path.name,
        "bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


def make_clean_nifti(arr: np.ndarray, affine: np.ndarray, descrip: str, tr_sec: float) -> nib.Nifti1Image:
    img = nib.Nifti1Image(arr, affine)
    hdr = img.header
    hdr.set_xyzt_units("mm", "sec")
    hdr["pixdim"][4] = tr_sec
    hdr.set_sform(affine, code=1)
    hdr.set_qform(affine, code=0)
    hdr["descrip"] = descrip.encode("ascii")[:80]
    hdr["scl_slope"] = 1.0
    hdr["scl_inter"] = 0.0
    return img


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", required=True, type=Path, help="Directory with PCMTest_*.nii files")
    parser.add_argument("--out", required=True, type=Path, help="Output directory for .nii.gz examples")
    args = parser.parse_args()

    ph_img = nib.load(str(args.src / "PCMTest_ph.nii"))
    mod_img = nib.load(str(args.src / "PCMTest_mod.nii"))
    roi_img = nib.load(str(args.src / "PCMTest_ph_Flow_data_ROIs.nii"))

    ph_arr = np.asarray(ph_img.dataobj, dtype=np.float32)
    mod_arr = np.asarray(mod_img.dataobj, dtype=np.float32)
    roi_arr = (np.asarray(roi_img.dataobj, dtype=np.float32) > 0.5).astype(np.uint8)

    affine = ph_img.affine.astype(np.float64)
    if not np.allclose(affine, mod_img.affine, atol=1e-6):
        raise ValueError("Velocity and modulus affines differ")
    if not np.allclose(affine, roi_img.affine, atol=1e-6):
        raise ValueError("Velocity and ROI affines differ")

    tr_sec = float(ph_img.header["pixdim"][4])
    if not np.isfinite(tr_sec) or tr_sec <= 0:
        tr_sec = 1.0 / ph_arr.shape[3]

    manifest = [
        write_deterministic_nii_gz(
            make_clean_nifti(ph_arr, affine, "PCMCalculator MIT neck 2D cine PC-MRI velocity (cm/s, VENC 100)", tr_sec),
            args.out / "neck_pc_velocity.nii.gz",
        ),
        write_deterministic_nii_gz(
            make_clean_nifti(mod_arr, affine, "PCMCalculator MIT neck 2D cine PC-MRI modulus magnitude", tr_sec),
            args.out / "neck_pc_modulus.nii.gz",
        ),
        write_deterministic_nii_gz(
            make_clean_nifti(roi_arr, affine, "PCMCalculator MIT dynamic 4D carotid lumen ROI (uint8)", tr_sec),
            args.out / "neck_pc_carotid_roi4d.nii.gz",
        ),
    ]
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
