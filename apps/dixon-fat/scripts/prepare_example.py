#!/usr/bin/env python3
"""Reproducibly prepare the pinned 3T human knee 6-echo GRE example for apps/dixon-fat.

Source:
  Rossi et al. (2023), MRM 90(6):2348-2366, doi:10.1002/mrm.29813
  Zenodo record 10.5281/zenodo.7789414 (CC BY 4.0), archive V7.zip, directory V7/MEGRE/.

Usage:
  python3 apps/dixon-fat/scripts/prepare_example.py <path-to-V7.zip> <output-dir>
"""

import hashlib
import os
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np


def main():
    if len(sys.argv) != 3:
        print("Usage: prepare_example.py <V7.zip> <output-dir>", file=sys.stderr)
        sys.exit(2)

    zip_path = Path(sys.argv[1])
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as tmp:
        tmp_path = Path(tmp)
        dcm_dir = tmp_path / "dcm"
        nii_dir = tmp_path / "nii"
        nii_dir.mkdir()

        with zipfile.ZipFile(zip_path) as zf:
            members = [m for m in zf.namelist() if m.startswith("V7/MEGRE/")]
            zf.extractall(dcm_dir, members)

        subprocess.run(
            ["dcm2niix", "-z", "y", "-o", str(nii_dir), "-f", "megre_%s_%e", str(dcm_dir / "V7" / "MEGRE")],
            check=True,
        )

        ref = nib.load(nii_dir / "megre_77_1.nii.gz")
        mags = np.stack(
            [nib.load(nii_dir / f"megre_77_{e}.nii.gz").get_fdata().astype(np.float32) for e in range(1, 7)],
            axis=-1,
        )
        phs = np.stack(
            [nib.load(nii_dir / f"megre_78_{e}_ph.nii.gz").get_fdata().astype(np.float32) for e in range(1, 7)],
            axis=-1,
        )

        # Zero-based, stop-exclusive axial crop z = 40:72 (32 slices = 64 mm across knee joint)
        z0, z1 = 40, 72
        M = mags[:, :, z0:z1, :]
        P = phs[:, :, z0:z1, :]
        aff = ref.affine.copy()
        aff[:3, 3] = ref.affine[:3, :3] @ np.array([0, 0, z0]) + ref.affine[:3, 3]

        hdr_m = ref.header.copy()
        hdr_m.set_data_dtype(np.int16)
        img_m = nib.Nifti1Image(np.round(M).astype(np.int16), aff, hdr_m)
        img_m.header["scl_slope"] = np.float32(1.0)
        img_m.header["scl_inter"] = np.float32(0.0)
        mag_out = out_dir / "knee_megre6_mag.nii.gz"
        nib.save(img_m, mag_out)

        hdr_p = ref.header.copy()
        hdr_p.set_data_dtype(np.int16)
        img_p = nib.Nifti1Image(np.round(P / 2.0).astype(np.int16), aff, hdr_p)
        img_p.header["scl_slope"] = np.float32(2.0 * np.pi / 4096.0)
        img_p.header["scl_inter"] = np.float32(0.0)
        ph_out = out_dir / "knee_megre6_phase.nii.gz"
        nib.save(img_p, ph_out)

        for p in [mag_out, ph_out]:
            h = hashlib.sha256(p.read_bytes()).hexdigest()
            print(f"{p.name}: {p.stat().st_size} bytes, sha256={h}")


if __name__ == "__main__":
    main()
