#!/usr/bin/env python3
"""Prepare pinned CC BY 4.0 example datasets for the Myelin Water Imaging webapp.

Datasets:
1. CALIPR 3T human brain 56-echo MESE (Zenodo 8049179, Dvorak et al. 2023 Science Advances, CC BY 4.0)
   - Source: calipr_repro_c01_brain_calipr_1.nii.gz (240 x 240 x 100 x 56, 1.0 mm reconstructed, Delta TE = 6.0 ms, TR = 1252 ms)
   - Output: stride-decimated 3x in-plane 2-slice slab z = 50..51 (80 x 80 x 2 x 56, 3.0 x 3.0 x 1.0 mm, exact sform/qform).
2. qMRLab 32-echo MWF software demo (OSF bes6f v3 / parent node tmdfu, CC BY 4.0)
   - Source: mwf.zip (MET2data.mat 64 x 64 x 1 x 32, Delta TE = 10.0 ms; Mask.mat 2,540 voxels)
   - Output: lossless float32 NIfTI + uint8 binary mask with nominal 1 mm identity sform/qform.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import os
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.io import loadmat

CALIPR_URL = "https://zenodo.org/records/8049179/files/calipr_repro_c01_brain_calipr_1.nii.gz?download=1"
CALIPR_SHA256 = "2dbe25b8ccc5f0852ea4b5b3c69fd412d38fdc97cf0cce0a900cec742e143ca2"
CALIPR_SLICE_Z = 50
CALIPR_NUM_SLICES = 2
CALIPR_STRIDE = 3

QMRLAB_URL = "https://osf.io/bes6f/download?version=3"
QMRLAB_SHA256 = "289bba502018de4c126519edb77e820ea43601b3a0a75543bd393048dc696a21"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_deterministic_nii_gz(img: nib.Nifti1Image, out_path: Path) -> None:
    raw_bytes = img.to_bytes()
    with out_path.open("wb") as raw_f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_f, mtime=0) as gz:
            gz.write(raw_bytes)


def ensure_source(url: str, expected_sha256: str, cache_path: Path) -> Path:
    if cache_path.exists():
        digest = sha256_file(cache_path)
        if digest == expected_sha256:
            return cache_path
        raise RuntimeError(f"Cached {cache_path} SHA-256 mismatch: {digest} != {expected_sha256}")
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = cache_path.with_suffix(cache_path.suffix + ".part")
    urllib.request.urlretrieve(url, tmp_path)
    digest = sha256_file(tmp_path)
    if digest != expected_sha256:
        tmp_path.unlink(missing_ok=True)
        raise RuntimeError(f"Downloaded {url} SHA-256 mismatch: {digest} != {expected_sha256}")
    tmp_path.replace(cache_path)
    return cache_path


def prepare_calipr(src_path: Path, out_dir: Path) -> Path:
    img = nib.load(str(src_path))
    data = np.asarray(img.dataobj, dtype=np.float32)
    if data.shape != (240, 240, 100, 56):
        raise RuntimeError(f"Unexpected CALIPR shape: {data.shape}")

    # Stride decimation mapping output index (i, j, k) -> source index (3*i, 3*j, CALIPR_SLICE_Z + k)
    sub = np.ascontiguousarray(
        data[::CALIPR_STRIDE, ::CALIPR_STRIDE, CALIPR_SLICE_Z : CALIPR_SLICE_Z + CALIPR_NUM_SLICES, :],
        dtype=np.float32,
    )
    src_affine = img.affine.astype(np.float64)
    index_map = np.array(
        [
            [CALIPR_STRIDE, 0.0, 0.0, 0.0],
            [0.0, CALIPR_STRIDE, 0.0, 0.0],
            [0.0, 0.0, 1.0, float(CALIPR_SLICE_Z)],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    new_affine = src_affine @ index_map

    out_img = nib.Nifti1Image(sub, new_affine)
    out_img.set_data_dtype(np.float32)
    out_img.set_sform(new_affine, code=1)
    out_img.set_qform(new_affine, code=1)
    out_img.header.set_xyzt_units(xyz="mm", t="sec")
    zooms = list(out_img.header.get_zooms())
    zooms[3] = float(img.header.get_zooms()[3])  # preserve TR = 1.252 s in pixdim[4]
    out_img.header.set_zooms(tuple(zooms))
    out_img.header["descrip"] = b"CALIPR 3T MESE z=50..51 3x decimated (Zenodo 8049179, CC BY 4.0)"

    out_path = out_dir / "calipr_3t_brain_mese.nii.gz"
    write_deterministic_nii_gz(out_img, out_path)
    return out_path


def prepare_qmrlab(zip_path: Path, out_dir: Path) -> tuple[Path, Path]:
    with zipfile.ZipFile(zip_path, "r") as zf:
        met2_bytes = zf.read("MET2data.mat")
        mask_bytes = zf.read("Mask.mat")

    met2_mat = loadmat(io.BytesIO(met2_bytes))
    mask_mat = loadmat(io.BytesIO(mask_bytes))
    met2 = np.asarray(met2_mat["MET2data"], dtype=np.float32)
    mask_raw = np.asarray(mask_mat["Mask"])
    if mask_raw.ndim == 2:
        mask_raw = mask_raw[:, :, np.newaxis]
    mask = (mask_raw > 0).astype(np.uint8)
    if met2.shape != (64, 64, 1, 32) or mask.shape != (64, 64, 1):
        raise RuntimeError(f"Unexpected qMRLab shapes: MET2={met2.shape}, Mask={mask.shape}")

    affine = np.eye(4, dtype=np.float64)

    img_4d = nib.Nifti1Image(np.ascontiguousarray(met2), affine)
    img_4d.set_data_dtype(np.float32)
    img_4d.set_sform(affine, code=1)
    img_4d.set_qform(affine, code=1)
    img_4d.header.set_xyzt_units(xyz="mm", t="sec")
    img_4d.header.set_zooms((1.0, 1.0, 1.0, 0.01))
    img_4d.header["descrip"] = b"qMRLab 32-echo MWF demo (OSF bes6f v3, nominal 1mm, CC BY 4.0)"

    img_mask = nib.Nifti1Image(np.ascontiguousarray(mask), affine)
    img_mask.set_data_dtype(np.uint8)
    img_mask.set_sform(affine, code=1)
    img_mask.set_qform(affine, code=1)
    img_mask.header.set_xyzt_units(xyz="mm")
    img_mask.header.set_zooms((1.0, 1.0, 1.0))
    img_mask.header["descrip"] = b"qMRLab 32-echo MWF demo mask (2540 voxels, CC BY 4.0)"

    out_4d = out_dir / "qmrlab_32echo_mwf.nii.gz"
    out_mask = out_dir / "qmrlab_32echo_mask.nii.gz"
    write_deterministic_nii_gz(img_4d, out_4d)
    write_deterministic_nii_gz(img_mask, out_mask)
    return out_4d, out_mask


def write_readme(out_dir: Path, files: list[Path]) -> None:
    lines = [
        "# Myelin Water Imaging (MWI) Example Datasets",
        "",
        "Pinned open-access datasets for `apps/myelin-water`, both licensed under **CC BY 4.0**.",
        "",
        "## 1. `calipr_3t_brain_mese.nii.gz`",
        "",
        "- **Source:** Zenodo record `8049179` (`calipr_repro_c01_brain_calipr_1.nii.gz`,",
        f"  SHA-256 `{CALIPR_SHA256}`), Dvorak et al. (2023) *Science Advances* `doi:10.1126/sciadv.adh9853`.",
        "- **License:** CC BY 4.0.",
        "- **Acquisition:** 3T Philips human brain 3D GRASE CALIPR, 56 echoes, `Delta TE = 6.0 ms`, `TR = 1252 ms`,",
        "  1.7 mm acquired / 1.0 mm reconstructed isotropic.",
        "- **Preparation:** Two adjacent axial slices `z = 50..51`, stride-decimated 3x in-plane (`data[::3, ::3, 50:52, :]`),",
        "  output shape `80 x 80 x 2 x 56` (`3.0 x 3.0 x 1.0 mm` voxels with exact updated sform/qform).",
        "- **Note:** The volume is not skull-stripped; default first-echo threshold masking (10% of first-echo maximum)",
        "  includes scalp voxels unless an optional brain mask is supplied.",
        "",
        "## 2. `qmrlab_32echo_mwf.nii.gz` + `qmrlab_32echo_mask.nii.gz`",
        "",
        "- **Source:** qMRLab `mwf` example dataset on OSF (`bes6f` v3, parent node `tmdfu`,",
        f"  SHA-256 `{QMRLAB_SHA256}`), Karakuzu et al. (2020) *JOSS* `doi:10.21105/joss.02343`.",
        "- **License:** CC BY 4.0.",
        "- **Data:** 32-echo spin-echo software demo slice (`64 x 64 x 1 x 32`, `Delta TE = 10.0 ms`, `10..320 ms`)",
        "  with paired binary ROI mask (`2,540` voxels) and nominal 1.0 mm identity sform/qform.",
        "- **Note:** This is a software demo dataset (high short-T2 fraction and stimulated-echo oscillations",
        "  corresponding to refocusing flip angle ~154 deg), not a physiological healthy brain myelin reference.",
        "",
        "## Output Checksums",
        "",
    ]
    for p in files:
        lines.append(f"- `{p.name}` ({p.stat().st_size} bytes): `{sha256_file(p)}`")
    (out_dir / "README.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path(os.environ.get("TMPDIR", tempfile.gettempdir())) / "mwf-probe",
    )
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    calipr_src = ensure_source(CALIPR_URL, CALIPR_SHA256, args.cache_dir / "calipr_c01_brain_1.nii.gz")
    qmrlab_src = ensure_source(QMRLAB_URL, QMRLAB_SHA256, args.cache_dir / "mwf.zip")

    calipr_out = prepare_calipr(calipr_src, args.out_dir)
    qmrlab_out, qmrlab_mask = prepare_qmrlab(qmrlab_src, args.out_dir)
    write_readme(args.out_dir, [calipr_out, qmrlab_out, qmrlab_mask])

    for p in [calipr_out, qmrlab_out, qmrlab_mask]:
        print(f"{p.name}: {p.stat().st_size} bytes, sha256={sha256_file(p)}")


if __name__ == "__main__":
    main()
