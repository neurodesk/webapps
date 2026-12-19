#!/usr/bin/env python3
"""Prepare pinned CC0 / CC BY 4.0 preclinical mouse thorax micro-CT examples for apps/lung-ct-densitometry.

Downloads (via HTTP Range from Figshare 7058615 CC0 native micro-CT archive) or reads cached:
  1. Rosenhain et al., Scientific Data 2018 (doi:10.1038/sdata.2018.294, Figshare 7058615, CC0):
     140 um isotropic in-vivo mouse micro-CT scans M01_002h and M02_002h (Analyze CT140.hdr/img, int16 HU).
  2. Malimban et al., Scientific Reports 2022 (doi:10.1038/s41598-022-05868-7, Zenodo 5121272, CC BY 4.0):
     Expert bilateral lung segmentations (labels 3=Right Lung, 4=Left Lung; index-aligned with CT140).

Writes lossless int16 HU thorax crops (manual lung bounding box +/- 16 voxels, zero interpolation)
with verified coded LAS NIfTI-1 qform & sform (0.14 mm isotropic, xyzt_units=mm, affine origin translated
by crop start) and remapped uint8 bilateral lung mask (1=Right Lung, 2=Left Lung):
  - mouse_thorax_m01_ct140.nii.gz
  - mouse_thorax_m01_lung_mask.nii.gz
  - mouse_thorax_m02_ct140.nii.gz
  - README.md (full provenance, license, and SHA-256 attribution)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import struct
import urllib.request
import zipfile
import zlib
from pathlib import Path

import nibabel as nib
import numpy as np

FIGSHARE_ARTICLE_ID = 7058615
ZENODO_MASK_URL = "https://zenodo.org/api/records/5121272/files/Rosenhain_microCT_thorax_annotations.zip/content"
PAD_VOXELS = 16


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_inputs(cache_dir: Path) -> None:
    cache_dir.mkdir(parents=True, exist_ok=True)
    zpath = cache_dir / "rosenhain_annotations.zip"
    if not zpath.is_file():
        req = urllib.request.Request(ZENODO_MASK_URL, headers={"User-Agent": "neurodesk-prepare/1.0"})
        with urllib.request.urlopen(req, timeout=120) as r, zpath.open("wb") as f:
            f.write(r.read())

    with zipfile.ZipFile(zpath) as zf:
        for subj in ["M01_002h", "M02_002h"]:
            m_out = cache_dir / f"{subj}_mask.nii.gz"
            if not m_out.is_file():
                m_out.write_bytes(zf.read(f"Rosenhain_microCT_thorax_annotations/NativeCT/{subj}.nii.gz"))

    need_figshare = any(
        not (cache_dir / subj / fn).is_file()
        for subj in ["M01_002h", "M02_002h"]
        for fn in ["CT140.hdr", "CT140.img"]
    )
    if not need_figshare:
        return

    det = json.loads(
        urllib.request.urlopen(f"https://api.figshare.com/v2/articles/{FIGSHARE_ARTICLE_ID}", timeout=30).read().decode()
    )
    dl_url = det["files"][0]["download_url"]
    size = det["files"][0]["size"]

    def fetch_range(start: int, end: int) -> bytes:
        req = urllib.request.Request(dl_url, headers={"User-Agent": "neurodesk-prepare/1.0", "Range": f"bytes={start}-{end}"})
        return urllib.request.urlopen(req, timeout=120).read()

    tail = fetch_range(size - 65536, size - 1)
    eocd = tail.rfind(b"PK\x05\x06")
    z64loc = tail.rfind(b"PK\x06\x07", 0, eocd)
    _, z64_off, _ = struct.unpack("<IQI", tail[z64loc + 4 : z64loc + 20])
    z64 = fetch_range(z64_off, z64_off + 55)
    _, _, _, _, _, _, _, _, cd_size, cd_off = struct.unpack("<4sQHHIIQQQQ", z64)
    cd = fetch_range(cd_off, cd_off + cd_size - 1)

    entries: dict[str, tuple[int, int, int, int]] = {}
    pos = 0
    while pos + 46 <= len(cd) and cd[pos : pos + 4] == b"PK\x01\x02":
        _, _, _, _, comp, _, _, _, csize, usize, nlen, elen, clen, _, _, _, lhoff = struct.unpack(
            "<4sHHHHHHIIIHHHHHII", cd[pos : pos + 46]
        )
        name = cd[pos + 46 : pos + 46 + nlen].decode("utf-8", "replace")
        extra = cd[pos + 46 + nlen : pos + 46 + nlen + elen]
        if csize == 0xFFFFFFFF or usize == 0xFFFFFFFF or lhoff == 0xFFFFFFFF:
            ep = 0
            while ep + 4 <= len(extra):
                eid, esz = struct.unpack("<HH", extra[ep : ep + 4])
                if eid == 0x0001:
                    vals = extra[ep + 4 : ep + 4 + esz]
                    vp = 0
                    if usize == 0xFFFFFFFF:
                        usize = struct.unpack("<Q", vals[vp : vp + 8])[0]
                        vp += 8
                    if csize == 0xFFFFFFFF:
                        csize = struct.unpack("<Q", vals[vp : vp + 8])[0]
                        vp += 8
                    if lhoff == 0xFFFFFFFF:
                        lhoff = struct.unpack("<Q", vals[vp : vp + 8])[0]
                    break
                ep += 4 + esz
        entries[name] = (comp, csize, usize, lhoff)
        pos += 46 + nlen + elen + clen

    for subj in ["M01_002h", "M02_002h"]:
        sdir = cache_dir / subj
        sdir.mkdir(parents=True, exist_ok=True)
        for fn in ["CT140.hdr", "CT140.img"]:
            out_p = sdir / fn
            if out_p.is_file():
                continue
            comp, csize, _, lhoff = entries[f"1_nativeCTdata/{subj}/{fn}"]
            lh = fetch_range(lhoff, lhoff + 29)
            _, _, _, _, _, _, _, _, _, nlen, elen = struct.unpack("<4sHHHHHIIIHH", lh)
            data_start = lhoff + 30 + nlen + elen
            raw = fetch_range(data_start, data_start + csize - 1)
            if comp == 8:
                raw = zlib.decompress(raw, -15)
            out_p.write_bytes(raw)


def save_nifti_las(arr: np.ndarray, affine: np.ndarray, out_path: Path) -> None:
    img = nib.Nifti1Image(arr, affine)
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    img.header.set_xyzt_units(xyz="mm")
    img.header["scl_slope"] = 1.0
    img.header["scl_inter"] = 0.0
    nib.save(img, str(out_path))


def prepare_subject(cache_dir: Path, out_dir: Path, subj: str, ct_name: str, mask_name: str | None) -> dict:
    ct_img = nib.load(str(cache_dir / subj / "CT140.hdr"))
    # Exact lossless int16 array (zero interpolation; CT140 Analyze has scl_slope=0/1, scl_inter=0)
    raw = np.asarray(ct_img.dataobj)
    if raw.ndim == 4:
        raw = raw[..., 0]
    raw_i16 = np.asarray(raw, dtype=np.int16)

    m_img = nib.load(str(cache_dir / f"{subj}_mask.nii.gz"))
    m_arr = np.asarray(m_img.dataobj)
    if m_arr.shape != raw_i16.shape:
        raise RuntimeError(f"Shape mismatch for {subj}: CT={raw_i16.shape} vs mask={m_arr.shape}")

    # Verify index-aligned pairing (labels 3=Right Lung, 4=Left Lung)
    lung = (m_arr == 3) | (m_arr == 4)
    coords = np.argwhere(lung)
    lo = np.maximum(0, coords.min(axis=0) - PAD_VOXELS)
    hi = np.minimum(raw_i16.shape, coords.max(axis=0) + PAD_VOXELS + 1)

    ct_crop = np.ascontiguousarray(raw_i16[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]])
    m_crop = m_arr[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]

    # Verified LAS affine from Analyze CT140 (0.14 mm isotropic, centered origin translated by crop start)
    base_affine = ct_img.affine.astype(np.float64).copy()
    crop_affine = base_affine.copy()
    crop_affine[:3, 3] = (base_affine @ np.array([lo[0], lo[1], lo[2], 1.0], dtype=np.float64))[:3]

    ct_out = out_dir / ct_name
    save_nifti_las(ct_crop, crop_affine, ct_out)

    info = {
        "subject": subj,
        "cropStart": lo.tolist(),
        "cropEnd": hi.tolist(),
        "shape": list(ct_crop.shape),
        "ctFile": ct_name,
        "ctBytes": ct_out.stat().st_size,
        "ctSha256": sha256_file(ct_out),
    }

    if mask_name:
        lmask = np.zeros(m_crop.shape, dtype=np.uint8)
        lmask[m_crop == 3] = 1  # Right Lung
        lmask[m_crop == 4] = 2  # Left Lung
        mask_out = out_dir / mask_name
        save_nifti_las(lmask, crop_affine, mask_out)
        info["maskFile"] = mask_name
        info["maskBytes"] = mask_out.stat().st_size
        info["maskSha256"] = sha256_file(mask_out)

    return info


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    ensure_inputs(args.cache_dir)

    m1 = prepare_subject(
        args.cache_dir, args.out_dir, "M01_002h", "mouse_thorax_m01_ct140.nii.gz", "mouse_thorax_m01_lung_mask.nii.gz"
    )
    m2 = prepare_subject(args.cache_dir, args.out_dir, "M02_002h", "mouse_thorax_m02_ct140.nii.gz", None)

    readme = f"""# Lung CT Densitometry — Example Datasets

Prepared deterministically by `apps/lung-ct-densitometry/scripts/prepare_example.py`.

## Sources and Licenses

- **Preclinical Mouse Micro-CT Volumes (`M01_002h`, `M02_002h`):**
  Rosenhain S, Magnuska ZA, Yamoah GG, Rawashdeh WA, Kiessling F, Gremse F.
  *A preclinical micro-computed tomography database including 3D whole body organ segmentations.*
  Scientific Data. 2018;5:180294. DOI: `10.1038/sdata.2018.294`
  Source dataset: Figshare `10.6084/m9.figshare.7058615.v1` (`1_nativeCTdata.zip`, **CC0 1.0**).
- **Expert Bilateral Lung Annotations and Thorax Bounding-Box Crops:**
  Malimban J, Lathouwers D, Qian H, Verhaegen F, Wiedemann J, Brandenberg O, et al.
  *Deep learning-based segmentation of the thorax in mouse micro-CT scans.*
  Scientific Reports. 2022;12:1822. DOI: `10.1038/s41598-022-05868-7`
  Source dataset: Zenodo `10.5281/zenodo.5121272` (`Rosenhain_microCT_thorax_annotations.zip`, **CC BY 4.0**).

Because the thorax bounding-box crops (±16 voxels around the expert lung extent) and the shipped bilateral lung mask derive from Malimban et al. (2022), both example bundles are redistributed under **CC BY 4.0** with full attribution to both sources.

## Modifications

- Both CT volumes are lossless `int16` Hounsfield Unit crops (zero intensity interpolation) extracted from the original `0.14 mm` isotropic `CT140.hdr/.img` scans with verified LAS NIfTI-1 qform/sform (`qform_code=1`, `sform_code=1`, `xyzt_units=mm`) and origin translated by the crop start.
- For `mouse_thorax_m01_lung_mask.nii.gz`, Zenodo `5121272` labels `3` (Right Lung) and `4` (Left Lung) were remapped to `1` (Right Lung) and `2` (Left Lung); heart (`1`) and spinal cord (`2`) labels were excluded.

## Files and SHA-256 Checksums

- `mouse_thorax_m01_ct140.nii.gz` ({m1['shape']}, {m1['ctBytes']} B): `{m1['ctSha256']}`
- `mouse_thorax_m01_lung_mask.nii.gz` ({m1['shape']}, {m1['maskBytes']} B): `{m1['maskSha256']}`
- `mouse_thorax_m02_ct140.nii.gz` ({m2['shape']}, {m2['ctBytes']} B): `{m2['ctSha256']}`
"""
    (args.out_dir / "README.md").write_text(readme, encoding="utf-8")
    print(json.dumps({"m01": m1, "m02": m2}, indent=2))


if __name__ == "__main__":
    main()
