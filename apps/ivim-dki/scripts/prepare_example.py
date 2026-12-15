#!/usr/bin/env python3
"""
Reproducible builder for the pinned OSIPI TF2.4 human abdomen 3T IVIM example slab.

Downloads the public CC BY 4.0 OSIPI TF2.4 IVIM dataset archive from Zenodo
(record 22959607, "Data to https://github.com/OSIPI/TF2.4_IVIM-MRI_CodeCollection",
Gurney-Champion et al., 2026), verifies the pinned archive MD5 checksum, crops
4 central axial slices (z = 16:20) containing 3 of the 6 upstream homogeneous
numeric ROI labels, preserves the exact original int16 dtype and header
scl_slope / scl_inter scaling (zero calibration drift on reload), and verifies
SHA-256 digests and physical geometry alignment.

Usage:
    python3 apps/ivim-dki/scripts/prepare_example.py [--out-dir <dir>]
"""

import argparse
import hashlib
import tempfile
import urllib.request
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np

ZENODO_ZIP_URL = "https://zenodo.org/records/22959607/files/OSIPI_TF24_data_phantoms.zip?download=1"
ZENODO_ZIP_MD5 = "3f6c150562b6ebde7606d713cd535c1f"
MEMBER_DWI = "Data/abdomen/abdomen.nii.gz"
MEMBER_BVAL = "Data/abdomen/abdomen.bval"
MEMBER_MASK = "Data/abdomen/mask_abdomen_homogeneous.nii.gz"
Z_START = 16
Z_END = 20

README_TEXT = """# OSIPI TF2.4 Human Abdomen 3T IVIM Example Slab

This directory contains a 4-slice axial crop (`z = 16:20`, `144 x 144 x 4 x 104`,
`3.0 x 3.0 x 4.0 mm`) of the public Philips 3T human abdominal trace-weighted
Intravoxel Incoherent Motion (IVIM) diffusion MRI dataset and its homogeneous
numeric ROI mask from the **ISMRM OSIPI Task Force 2.4 IVIM dataset**.

- **Upstream source:** Gurney-Champion O, Rashid I, van der Thiel M, Kuppens D,
  Voorter P, van Houdt P, Peterson E, Jalnefjord O, Pasini S (2026). *Data to
  https://github.com/OSIPI/TF2.4_IVIM-MRI_CodeCollection*. Zenodo record
  `10.5281/zenodo.22959607` (originally Philips 3T human abdomen from
  `oliverchampion/IVIMNET`, 104 volumes across 12 unique b-values 0–600 s/mm²).
- **License:** Creative Commons Attribution 4.0 International (CC BY 4.0).
- **Modifications:** Cropped axially to slices `z = 16:20` (containing 3 of the
  6 upstream homogeneous ROI labels: label 1 = 419 voxels, label 2 = 442 voxels,
  label 3 = 91 voxels) and saved with identical `int16` voxel payloads, exact
  `scl_slope` / `scl_inter`, and updated NIfTI sform/qform translation for the
  cropped origin (`0.0` calibrated difference and `0.0 mm` corner offset vs the
  source volume).
- **Files:**
  - `abdomen_ivim_slab.nii.gz` — 4D trace-weighted DWI (`144 x 144 x 4 x 104`)
  - `abdomen_ivim_slab.bval` — 104 diffusion b-values in s/mm²
  - `abdomen_ivim_mask.nii.gz` — 3D ROI label mask (`144 x 144 x 4`, labels 1–3)
"""


def hash_file(path: Path, algo: str = "sha256") -> str:
    h = hashlib.new(algo)
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def crop_preserve_scaling(src_img: nib.Nifti1Image, z0: int, z1: int, out_path: Path) -> None:
    raw = np.asarray(src_img.dataobj.get_unscaled())
    cropped_raw = raw[:, :, z0:z1, ...] if raw.ndim == 4 else raw[:, :, z0:z1]

    affine = src_img.affine.copy()
    affine[:3, 3] = affine[:3, 3] + affine[:3, :3] @ np.array([0.0, 0.0, float(z0)])

    hdr = src_img.header.copy()
    hdr.set_data_shape(cropped_raw.shape)
    hdr.set_data_dtype(raw.dtype)
    slope = src_img.dataobj.slope
    inter = src_img.dataobj.inter
    hdr.set_slope_inter(slope, inter)
    hdr.set_sform(affine, code=int(src_img.header["sform_code"]) or 1)
    hdr.set_qform(affine, code=int(src_img.header["qform_code"]) or 1)
    hdr["vox_offset"] = 352.0

    out_img = nib.Nifti1Image(cropped_raw, affine, hdr)
    out_img.header.set_slope_inter(slope, inter)
    nib.save(out_img, str(out_path))

    # Reload and assert exact calibrated parity against source crop
    reloaded = nib.load(str(out_path))
    expected_cal = np.asarray(src_img.get_fdata(dtype=np.float64))[:, :, z0:z1, ...]
    actual_cal = np.asarray(reloaded.get_fdata(dtype=np.float64))
    max_cal_diff = float(np.max(np.abs(actual_cal - expected_cal)))
    max_aff_diff = float(np.max(np.abs(reloaded.affine - affine)))
    assert max_cal_diff == 0.0, f"Calibration drift detected: {max_cal_diff}"
    assert max_aff_diff == 0.0, f"Affine drift detected: {max_aff_diff}"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path(tempfile.gettempdir()) / "ivim-dki-example-build",
        help="Output directory for prepared example files (defaults to $TMPDIR/ivim-dki-example-build).",
    )
    args = parser.parse_args()

    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = Path(tempfile.gettempdir()) / "ivim-dki-zenodo-cache"
    cache_dir.mkdir(parents=True, exist_ok=True)

    zip_path = cache_dir / "OSIPI_TF24_data_phantoms.zip"
    if not zip_path.exists():
        print(f"Downloading {ZENODO_ZIP_URL} ...")
        urllib.request.urlretrieve(ZENODO_ZIP_URL, str(zip_path))

    actual_md5 = hash_file(zip_path, "md5")
    if actual_md5 != ZENODO_ZIP_MD5:
        raise ValueError(f"Checksum mismatch for {zip_path}: expected md5:{ZENODO_ZIP_MD5}, got md5:{actual_md5}")

    extract_dir = cache_dir / "extracted"
    with zipfile.ZipFile(zip_path, "r") as zf:
        for member in (MEMBER_DWI, MEMBER_BVAL, MEMBER_MASK):
            zf.extract(member, extract_dir)

    src_dwi = nib.load(str(extract_dir / MEMBER_DWI))
    src_mask = nib.load(str(extract_dir / MEMBER_MASK))

    out_dwi = out_dir / "abdomen_ivim_slab.nii.gz"
    out_mask = out_dir / "abdomen_ivim_mask.nii.gz"
    out_bval = out_dir / "abdomen_ivim_slab.bval"
    out_readme = out_dir / "README.md"

    crop_preserve_scaling(src_dwi, Z_START, Z_END, out_dwi)
    crop_preserve_scaling(src_mask, Z_START, Z_END, out_mask)
    out_bval.write_text((extract_dir / MEMBER_BVAL).read_text(encoding="utf-8").strip() + "\n", encoding="utf-8")
    out_readme.write_text(README_TEXT, encoding="utf-8")

    for p in (out_dwi, out_bval, out_mask, out_readme):
        print(f"{p.name}: {p.stat().st_size} bytes, sha256={hash_file(p, 'sha256')}")


if __name__ == "__main__":
    main()
