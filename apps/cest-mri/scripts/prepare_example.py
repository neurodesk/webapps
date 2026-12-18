#!/usr/bin/env python3
"""Prepare deterministic CC BY 4.0 example NIfTI datasets for the CEST-MRI webapp.

Datasets:
1. 3T Pulseq-CEST APTw Multi-Vial Phantom (Zenodo 15053086, Liebeskind, CC BY 4.0)
   - Source: PULSEQ_HYBRID_GRE_2_2_5_APTW_001_RR_0015.zip (408 Siemens 3T DICOM .IMA files,
     224 x 184 x 12 x 34, 0.982 x 0.982 x 5.0 mm, 123.259 MHz; 34 frames: M0 at -300 ppm +
     33 saturation offsets -4.00..+4.00 ppm in 0.25 ppm steps per APTw_3T_001).
   - Output: lossless int16 3-slice cropped slab (rows 44:180, cols 26:162, slices 4:7 ->
     136 x 136 x 3 x 34) with exact DICOM-derived RAS sform/qform translated for the crop.

2. 11.7T Mouse Glioblastoma (GBM) In-Vivo CEST (Zenodo 21827753, Ghaemi et al.,
   Science Advances, doi:10.1126/sciadv.adz5324, CC BY 4.0)
   - Source: In_vivo-MRI_aggressive_v_less_agressive_GBM_tumors_in_mice_mode.zip,
     MRI Results-Main/APT Data/m1/{CEST_pwr4.mat, B0mapZ4.mat, ROImask1.mat, ref_M0mask_brain.mat}
     plus matched Bruker BioSpec 117/16 scan header Day16/m1/.../13/visu_pars
     (500.359 MHz, 16 x 16 mm FOV, 64 x 64 matrix -> 0.25 x 0.25 x 1.0 mm).
   - Output:
     * mouse_gbm_11p7t_cest.nii.gz (64 x 64 x 1 x 42, float32, 42 interleaved offsets:
       40 ppm M0 + -4.0..+4.0 ppm in 0.2 ppm steps using the authors' 500 Hz/ppm scale)
     * mouse_gbm_11p7t_b0_ppm.nii.gz (64 x 64 x 1, float32, B0mapZ4[:,:,1] / 500.0 ppm)
     * mouse_gbm_11p7t_roi_mask.nii.gz (64 x 64 x 1, uint8: 1=ROI 1 [308 vox], 2=ROI 2 [25 vox],
       3=ROI 3 [9 vox], 4=Remaining Brain inside Thmask [730 vox]; 1,072 brain voxels total)
     All three files share the exact Bruker visu_pars RAS affine accounting for the dual
     in-plane axis reversal verified against the raw 2dseq volume (max diff 5.68e-14).
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import os
import re
import tempfile
import urllib.request
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom
from scipy.io import loadmat

MAGMA_URL = (
    "https://zenodo.org/api/records/15053086/files/"
    "PULSEQ_HYBRID_GRE_2_2_5_APTW_001_RR_0015.zip/content"
)
MAGMA_SHA256 = "c3ac1233c238dfd623121f6b6e569e4240d712458e87d88702fa7dadba760497"
MAGMA_ROW_SLICE = slice(44, 180)
MAGMA_COL_SLICE = slice(26, 162)
MAGMA_Z_SLICE = slice(4, 7)

GBM_URL = (
    "https://zenodo.org/api/records/21827753/files/"
    "In_vivo-MRI_aggressive_v_less_agressive_GBM_tumors_in_mice_mode.zip/content"
)
GBM_SHA256 = "5b87daebfccb3c721364170b519fb2c545c70c21df826c28e5615eab8d000ceb"
GBM_PREFIX = "In_vivo-MRI_aggressive_v_less_agressive_GBM_tumors_in_mice_mode/MRI Results-Main"
GBM_VISU_PARS = f"{GBM_PREFIX}/Day16/m1/20230427_132610_TumorSphere_1_15/13/pdata/1/visu_pars"
GBM_M1 = f"{GBM_PREFIX}/APT Data/m1"
GBM_M2_VISU_PARS = f"{GBM_PREFIX}/Day1/m6/20230427_143218_TumorSphere_1_16/11/pdata/1/visu_pars"
GBM_M2 = f"{GBM_PREFIX}/APT Data/m2"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_source(url: str, expected_sha256: str, cache_path: Path) -> Path:
    if cache_path.exists():
        digest = sha256_file(cache_path)
        if digest != expected_sha256:
            raise RuntimeError(f"Cached {cache_path} SHA-256 mismatch: {digest} != {expected_sha256}")
        return cache_path
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache_path.with_suffix(".part")
    urllib.request.urlretrieve(url, tmp)
    digest = sha256_file(tmp)
    if digest != expected_sha256:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"Downloaded {url} SHA-256 mismatch: {digest} != {expected_sha256}")
    tmp.replace(cache_path)
    return cache_path


def write_deterministic_nii_gz(img: nib.Nifti1Image, out_path: Path) -> None:
    raw = img.to_bytes()
    with out_path.open("wb") as raw_f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_f, mtime=0) as gz:
            gz.write(raw)


def build_nifti(data: np.ndarray, affine: np.ndarray, *, time_unit: bool = False) -> nib.Nifti1Image:
    img = nib.Nifti1Image(data, affine)
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    if time_unit:
        img.header.set_xyzt_units(xyz="mm", t="sec")
    else:
        img.header.set_xyzt_units(xyz="mm")
    return img


def prepare_magma_phantom(zip_path: Path, out_dir: Path) -> dict:
    records = []
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            if info.is_dir() or "__MACOSX" in info.filename or not info.filename.endswith(".IMA"):
                continue
            ds = pydicom.dcmread(io.BytesIO(zf.read(info.filename)))
            records.append(
                (
                    round(float(ds.SliceLocation), 4),
                    int(ds.InstanceNumber),
                    ds.pixel_array.astype(np.int16),
                    np.array([float(v) for v in ds.ImagePositionPatient], dtype=np.float64),
                    np.array([float(v) for v in ds.ImageOrientationPatient], dtype=np.float64),
                    np.array([float(v) for v in ds.PixelSpacing], dtype=np.float64),
                )
            )

    slices = sorted({r[0] for r in records})
    n_s = len(slices)
    n_t = len(records) // n_s
    if n_s != 12 or n_t != 34:
        raise RuntimeError(f"Unexpected MAGMA2025 dimensions: slices={n_s}, frames={n_t}")

    h, w = records[0][2].shape
    vol = np.zeros((h, w, n_s, n_t), dtype=np.int16)
    slice_ipp = {}
    iop = None
    ps = None
    for si, sl in enumerate(slices):
        frames = sorted([r for r in records if r[0] == sl], key=lambda x: x[1])
        slice_ipp[si] = frames[0][3]
        if iop is None:
            iop = frames[0][4]
            ps = frames[0][5]
        for ti, r in enumerate(frames):
            vol[:, :, si, ti] = r[2]

    # Build exact DICOM LPS -> NIfTI RAS affine for array axes (row, col, slice):
    # Array axis 0 = row (step along iop[3:6] * ps[0])
    # Array axis 1 = col (step along iop[0:3] * ps[1])
    # Array axis 2 = slice (step along ipp[z+1] - ipp[z])
    row_dir_lps = iop[3:6] * ps[0]
    col_dir_lps = iop[0:3] * ps[1]
    z0 = MAGMA_Z_SLICE.start
    sl_dir_lps = slice_ipp[z0 + 1] - slice_ipp[z0]
    origin_lps = (
        slice_ipp[z0]
        + MAGMA_ROW_SLICE.start * row_dir_lps
        + MAGMA_COL_SLICE.start * col_dir_lps
    )

    lps_to_ras = np.diag([-1.0, -1.0, 1.0, 1.0])
    aff_lps = np.eye(4, dtype=np.float64)
    aff_lps[:3, 0] = row_dir_lps
    aff_lps[:3, 1] = col_dir_lps
    aff_lps[:3, 2] = sl_dir_lps
    aff_lps[:3, 3] = origin_lps
    affine = lps_to_ras @ aff_lps

    crop = np.ascontiguousarray(vol[MAGMA_ROW_SLICE, MAGMA_COL_SLICE, MAGMA_Z_SLICE, :], dtype=np.int16)
    out_path = out_dir / "magma2025_aptw_3t.nii.gz"
    write_deterministic_nii_gz(build_nifti(crop, affine, time_unit=True), out_path)
    return {
        "file": out_path.name,
        "shape": list(crop.shape),
        "sha256": sha256_file(out_path),
        "bytes": out_path.stat().st_size,
    }


def parse_visu_array(text: str, key: str, count: int) -> np.ndarray:
    m = re.search(rf"##\${key}=\([^)]+\)\s*([0-9eE.+\-\s]+)", text)
    if not m:
        raise RuntimeError(f"Missing {key} in Bruker visu_pars")
    vals = [float(x) for x in m.group(1).split()[:count]]
    return np.array(vals, dtype=np.float64)


def build_bruker_ras_affine(vp: str) -> np.ndarray:
    core_size = parse_visu_array(vp, "VisuCoreSize", 2)
    core_extent = parse_visu_array(vp, "VisuCoreExtent", 2)
    orient = parse_visu_array(vp, "VisuCoreOrientation", 9).reshape(3, 3)
    pos = parse_visu_array(vp, "VisuCorePosition", 3)
    thickness = float(parse_visu_array(vp, "VisuCoreFrameThickness", 1)[0])

    dx = core_extent[0] / core_size[0]
    dy = core_extent[1] / core_size[1]
    dz = thickness

    # Raw 2dseq is stored (frame, row, col) with row along orient[1], col along orient[0].
    # Verified empirically: CEST_pwr4.mat = raw[:, ::-1, ::-1].transpose(1, 2, 0).
    v0_lps = -orient[1] * dy
    v1_lps = -orient[0] * dx
    v2_lps = orient[2] * dz
    origin_lps = pos + (core_size[1] - 1) * orient[1] * dy + (core_size[0] - 1) * orient[0] * dx

    lps_to_ras = np.diag([-1.0, -1.0, 1.0, 1.0])
    aff_lps = np.eye(4, dtype=np.float64)
    aff_lps[:3, 0] = v0_lps
    aff_lps[:3, 1] = v1_lps
    aff_lps[:3, 2] = v2_lps
    aff_lps[:3, 3] = origin_lps
    return lps_to_ras @ aff_lps


def prepare_mouse_gbm(zip_path: Path, out_dir: Path) -> list[dict]:
    with zipfile.ZipFile(zip_path) as zf:
        vp1 = zf.read(GBM_VISU_PARS).decode("latin-1")
        vp2 = zf.read(GBM_M2_VISU_PARS).decode("latin-1")
        rd_mat = lambda base_p, name: loadmat(io.BytesIO(zf.read(f"{base_p}/{name}")))
        m4 = rd_mat(GBM_M1, "CEST_pwr4.mat")
        b0z4 = rd_mat(GBM_M1, "B0mapZ4.mat")["B0map"]
        roi1 = rd_mat(GBM_M1, "ROImask1.mat")["phantom_mask"]
        thmask = rd_mat(GBM_M1, "ref_M0mask_brain.mat")["Thmask"] > 0
        m2_c4 = rd_mat(GBM_M2, "CEST_pwr4.mat")

    affine1 = build_bruker_ras_affine(vp1)
    affine2 = build_bruker_ras_affine(vp2)

    cest_vol = np.ascontiguousarray(m4["MI_rare"][:, :, None, :], dtype=np.float32)
    b0_ppm = np.ascontiguousarray((b0z4[:, :, 1] / 500.0)[:, :, None], dtype=np.float32)

    # Neutral ROI mask inside Thmask: 1=ROI 1 (308), 2=ROI 2 (25), 3=ROI 3 (9), 4=Other Brain (730)
    label_2d = np.zeros((64, 64), dtype=np.uint8)
    label_2d[thmask] = 4
    for idx in range(3):
        label_2d[(roi1[:, :, idx] > 0) & thmask] = idx + 1
    mask_vol = np.ascontiguousarray(label_2d[:, :, None], dtype=np.uint8)

    m2_vol = np.ascontiguousarray(m2_c4["MI_rare"][:, :, None, :], dtype=np.float32)

    outputs = []
    for fname, arr, aff, is_4d in [
        ("mouse_gbm_11p7t_cest.nii.gz", cest_vol, affine1, True),
        ("mouse_gbm_11p7t_b0_ppm.nii.gz", b0_ppm, affine1, False),
        ("mouse_gbm_11p7t_roi_mask.nii.gz", mask_vol, affine1, False),
        ("mouse_gbm_11p7t_m2_cest.nii.gz", m2_vol, affine2, True),
    ]:
        p = out_dir / fname
        write_deterministic_nii_gz(build_nifti(arr, aff, time_unit=is_4d), p)
        outputs.append(
            {
                "file": p.name,
                "shape": list(arr.shape),
                "sha256": sha256_file(p),
                "bytes": p.stat().st_size,
            }
        )
    return outputs


def write_readme(out_dir: Path, magma_info: dict, gbm_infos: list[dict]) -> None:
    content = f"""# CEST-MRI Example Datasets

Both example datasets are derived from open CC BY 4.0 research archives on Zenodo.

## 1. 3T Pulseq-CEST Multi-Vial Phantom (`{magma_info['file']}`)

- **Source**: Alexander Liebeskind, *MAGMA_2025 Phantom Data*, Zenodo record `15053086`, DOI `10.5281/zenodo.15053086`
- **License**: CC BY 4.0
- **Source archive**: `PULSEQ_HYBRID_GRE_2_2_5_APTW_001_RR_0015.zip` (SHA-256 `{MAGMA_SHA256}`)
- **Acquisition**: 3T Siemens (`123.259473 MHz`), `0.982 × 0.982 × 5.0 mm`, 34 frames matching `APTw_3T_001_2uT_36SincGauss_DC90_2s_braintumor` (`M0` at `-300 ppm` followed by 33 offsets `-4.00` to `+4.00 ppm` in `0.25 ppm` steps).
- **Derivation**: Lossless `int16` 3-slice spatial crop (`rows[44:180]`, `cols[26:162]`, `slices[4:7]`, shape `136 × 136 × 3 × 34`; retains all 28,178 phantom voxels above 20% max `M0`) with DICOM LPS→RAS affine translated to the crop origin. Contains five cylindrical phantom vials embedded in a water background (three broad-MT compartments with `Z(±3.5 ppm) ≈ 0.54–0.60` and two narrow-water compartments with `Z(±3.5 ppm) ≈ 0.95`).

## 2. 11.7T Mouse Glioblastoma (GBM) In-Vivo CEST (`mouse_gbm_11p7t_*.nii.gz`)

- **Source**: Gehnaz Ghaemi, Hernando Lopez-Bertoni, Shreyas Duddannaya, Sophie Sall, John Laterra, Guanshu Liu, Jeff Bulte, *High mannose content of mesenchymal glioblastoma correlates with hydroxyl proton transfer-weighted (HPTw) MRI as noninvasive biomarker of tumor aggressiveness*, *Science Advances*, DOI `10.1126/sciadv.adz5324`, Zenodo record `21827753`
- **License**: CC BY 4.0
- **Source archive**: `In_vivo-MRI_aggressive_v_less_agressive_GBM_tumors_in_mice_mode.zip` (SHA-256 `{GBM_SHA256}`)
- **Acquisition**: Preclinical Bruker BioSpec 117/16 (`500.358791 MHz`, `2.9 µT` saturation, `TR = 5 s`), `16 × 16 mm` FOV, `64 × 64` matrix (`0.25 × 0.25 × 1.0 mm`), 42 interleaved offsets (`+40 ppm` `M0` followed by `±4.0..±0.2, 0.0 ppm` in `0.2 ppm` steps using the authors' `500 Hz/ppm` processing scale, differing by `0.07%` from `500.359 MHz`).
- **Derivation**:
  - `mouse_gbm_11p7t_cest.nii.gz` (`64 × 64 × 1 × 42`, `float32` converted from source `float64` `APT Data/m1/CEST_pwr4.mat`, max conversion diff `2.88e-5`).
  - `mouse_gbm_11p7t_b0_ppm.nii.gz` (`64 × 64 × 1`, `float32`, power-specific Lorentzian `B0` shift map `B0mapZ4[:,:,1] / 500.0` in ppm).
  - `mouse_gbm_11p7t_roi_mask.nii.gz` (`64 × 64 × 1`, `uint8` brain & ROI label map combining `ref_M0mask_brain.mat` and `ROImask1.mat`: `1 = ROI 1` [308 vox], `2 = ROI 2` [25 vox], `3 = ROI 3` [9 vox], `4 = Remaining Brain` [730 vox]; 1,072 brain voxels total).
  - `mouse_gbm_11p7t_m2_cest.nii.gz` (`64 × 64 × 1 × 42`, `float32`, second mouse brain `APT Data/m2/CEST_pwr4.mat`, matched to Bruker scan `Day1/m6/20230427_143218_TumorSphere_1_16/11/pdata/1/visu_pars`, max `2dseq` diff `1.53e-12`).
  - All NIfTI files carry exact RAS affines derived from their matched Bruker `visu_pars` headers, accounting for the dual in-plane axis reversal verified against `2dseq`.

## File Checksums (SHA-256)

- `{magma_info['file']}` ({magma_info['bytes']} bytes): `{magma_info['sha256']}`
"""
    for info in gbm_infos:
        content += f"- `{info['file']}` ({info['bytes']} bytes): `{info['sha256']}`\n"
    (out_dir / "README.md").write_text(content, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--magma-zip", type=Path, default=None)
    parser.add_argument("--gbm-zip", type=Path, default=None)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = Path(os.environ.get("TMPDIR", tempfile.gettempdir())) / "cest-example-cache"

    magma_zip = (
        args.magma_zip
        if args.magma_zip is not None
        else ensure_source(MAGMA_URL, MAGMA_SHA256, cache_dir / "magma2025_aptw.zip")
    )
    gbm_zip = (
        args.gbm_zip
        if args.gbm_zip is not None
        else ensure_source(GBM_URL, GBM_SHA256, cache_dir / "gbm_mouse.zip")
    )

    if sha256_file(magma_zip) != MAGMA_SHA256:
        raise RuntimeError(f"MAGMA zip SHA-256 mismatch: {magma_zip}")
    if sha256_file(gbm_zip) != GBM_SHA256:
        raise RuntimeError(f"GBM zip SHA-256 mismatch: {gbm_zip}")

    magma_info = prepare_magma_phantom(magma_zip, args.out_dir)
    gbm_infos = prepare_mouse_gbm(gbm_zip, args.out_dir)
    write_readme(args.out_dir, magma_info, gbm_infos)

    print("Prepared CEST-MRI examples:")
    for item in [magma_info, *gbm_infos]:
        print(f"  {item['file']}: shape={item['shape']} bytes={item['bytes']} sha256={item['sha256']}")


if __name__ == "__main__":
    main()
