#!/usr/bin/env python3
"""Prepare a full-brain, compact 8-volume full-Fourier DWI example for degibbs.

Replaces the 8-slice 101-volume slab (10.35 MB input -> 41 MB float32 output, squished
coronal/sagittal pancake views) with a full-brain ~56-64 slice x 8-volume subset (~3-5 MB)
of the exact same CC0 OpenNeuro ds005577 sub-107 AP full-Fourier DWI scan:
- Preserves full 3D cerebral + cerebellar brain geometry in 3-Plane view.
- Keeps 8 representative volumes (2 b=0 + 3 orthogonal b=1200 + 3 orthogonal b=3000) so
  Gibbs ringing removal runs ~12x faster and exports a ~12x smaller result while preserving
  authentic full-Fourier EPI ringing and complete bval/bvec/JSON BIDS sidecars.
"""

from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path

import nibabel as nib
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "degibbs"
EXAMPLE_ID = "ds005577-fullbrain"
REPLACES_BYTES = 10_349_883

COMMIT = "59eedf496ba2d20c55bb555414962fb7812631a5"
RAW_GH = f"https://raw.githubusercontent.com/OpenNeuroDatasets/ds005577/{COMMIT}/sub-107/dwi"
DWI_S3_URL = "https://s3.amazonaws.com/openneuro.org/ds005577/sub-107/dwi/sub-107_dir-AP_dwi.nii.gz"

BVAL_URL = f"{RAW_GH}/sub-107_dir-AP_dwi.bval"
BVEC_URL = f"{RAW_GH}/sub-107_dir-AP_dwi.bvec"
JSON_URL = f"{RAW_GH}/sub-107_dir-AP_dwi.json"

BVAL_SHA256 = "da890b74d0a531fda05d164ad12600aec9507cf42854bc04303b0f29b62f70f1"
BVEC_SHA256 = "6f8270c6568dd1b6e781bfb746ec221a2e4e484be0950a4a7c4deaed35303794"
DWI_SHA256 = "06d5a733005a9e463f1ca6b581d0a8725378b60967c23dd63d49cc04362e83b9"
JSON_SHA256 = "7e2d013f1a40cffa3f480574f9998334ae5fffe2d3aacf1d641731ecd4b71d59"


def load_nifti(path: Path) -> nib.Nifti1Image:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return nib.Nifti1Image.from_bytes(raw)


def pick_orthogonal_directions(indices: list[int], bvecs: np.ndarray, k: int = 3) -> list[int]:
    if len(indices) <= k:
        return list(indices)
    vecs = bvecs[:, indices].T.astype(np.float64)
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    vecs = vecs / norms
    chosen = [0]
    min_dist = np.full(len(indices), np.inf)
    for _ in range(1, k):
        d = 1.0 - np.abs(vecs @ vecs[chosen[-1]])
        min_dist = np.minimum(min_dist, d)
        min_dist[chosen] = -1.0
        chosen.append(int(np.argmax(min_dist)))
    return [indices[i] for i in chosen]


def select_volumes(bvals: np.ndarray, bvecs: np.ndarray) -> list[int]:
    b0_idx = [i for i, b in enumerate(bvals) if b <= 50]
    mid_idx = [i for i, b in enumerate(bvals) if 700 <= b <= 1500]
    high_idx = [i for i, b in enumerate(bvals) if b >= 2500]

    b0_pick = [b0_idx[0], b0_idx[len(b0_idx) // 2]] if len(b0_idx) >= 2 else b0_idx[:1]
    mid_pick = pick_orthogonal_directions(mid_idx, bvecs, 3)
    high_pick = pick_orthogonal_directions(high_idx, bvecs, 3)
    return sorted(set(b0_pick + mid_pick + high_pick))


def prepare(staging_root: Path, cache_root: Path) -> Path:
    cache_dir = cache_root / "downloads" / APP_ID
    dwi_path, dwi_sha = common.fetch_url(
        DWI_S3_URL,
        cache_dir=cache_dir,
        filename="sub-107_dir-AP_dwi.nii.gz",
        expected_sha256=DWI_SHA256,
    )
    bval_path, bval_sha = common.fetch_url(
        BVAL_URL, cache_dir=cache_dir, filename="sub-107_dir-AP_dwi.bval", expected_sha256=BVAL_SHA256
    )
    bvec_path, bvec_sha = common.fetch_url(
        BVEC_URL, cache_dir=cache_dir, filename="sub-107_dir-AP_dwi.bvec", expected_sha256=BVEC_SHA256
    )
    json_path, json_sha = common.fetch_url(
        JSON_URL, cache_dir=cache_dir, filename="sub-107_dir-AP_dwi.json", expected_sha256=JSON_SHA256
    )

    img = load_nifti(dwi_path)
    data = np.asarray(img.dataobj)
    bvals = np.array([float(x) for x in bval_path.read_text().split()], dtype=np.float64)
    bvecs = np.array(
        [[float(x) for x in line.split()] for line in bvec_path.read_text().splitlines() if line.strip()],
        dtype=np.float64,
    )
    selected = select_volumes(bvals, bvecs)
    sub = np.asarray(data[:, :, :, selected], dtype=np.int16)

    # Trim only empty outer inferior/superior air slices so full brain (60 slices) stays clean in 3-Plane view
    b0_vol = sub[:, :, :, 0]
    fg = b0_vol > np.percentile(b0_vol[b0_vol > 0], 50)
    z_coords = np.argwhere(fg)[:, 2]
    z0 = max(0, int(z_coords.min()) - 4)
    z1 = min(sub.shape[2], int(z_coords.max()) + 5)
    # Keep at least 60 slices (or full stack if <= 64) for crisp multiplanar proportions
    if z1 - z0 < 60:
        z0 = max(0, (z0 + z1) // 2 - 30)
        z1 = min(sub.shape[2], z0 + 60)
    sub = sub[:, :, z0:z1, :]

    new_aff = np.array(img.affine, dtype=np.float64, copy=True)
    new_aff[:3, 3] = new_aff[:3, 3] + new_aff[:3, :3] @ np.array([0.0, 0.0, float(z0)], dtype=np.float64)

    bundle_dir = staging_root / "examples-wave2" / APP_ID / EXAMPLE_ID
    bundle_dir.mkdir(parents=True, exist_ok=True)

    stem = "sub-107_dir-AP_desc-fullbrain8vol_dwi"
    nii_name = f"{stem}.nii.gz"
    bval_name = f"{stem}.bval"
    bvec_name = f"{stem}.bvec"
    json_name = f"{stem}.json"

    tr = float(img.header["pixdim"][4])
    _nbytes, sha = common.save_nifti_deterministic(
        bundle_dir / nii_name,
        sub,
        new_aff,
        xyzt_units=("mm", "sec"),
        tr=tr,
        dtype=np.int16,
        compresslevel=9,
    )

    bvals_sel = [round(bvals[i]) for i in selected]
    (bundle_dir / bval_name).write_text(" ".join(str(b) for b in bvals_sel) + "\n", encoding="utf-8")
    bvec_lines = [" ".join(f"{bvecs[r, i]:.6g}" for i in selected) for r in range(3)]
    (bundle_dir / bvec_name).write_text("\n".join(bvec_lines) + "\n", encoding="utf-8")

    meta = json.loads(json_path.read_text(encoding="utf-8"))
    if isinstance(meta.get("SliceTiming"), list) and len(meta["SliceTiming"]) == data.shape[2]:
        meta["SliceTiming"] = meta["SliceTiming"][z0:z1]
    (bundle_dir / json_name).write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")

    files_spec = [
        {"role": "image", "name": nii_name},
        {"role": "bval", "name": bval_name},
        {"role": "bvec", "name": bvec_name},
        {"role": "sidecar", "name": json_name},
    ]

    nz = sub.shape[2]
    nvol = sub.shape[3]
    suggested = {
        "id": EXAMPLE_ID,
        "label": f"Full-brain full-Fourier DWI ({nz} slices, {nvol} volumes)",
        "description": (
            f"OpenNeuro ds005577 sub-107 AP (CC0): {nz} axial slices (2 mm isotropic, full brain), "
            f"{nvol} volumes across b = 0, 1200 and 3000 s/mm², full Fourier (PartialFourier = 1), "
            f"with matching bval, bvec and BIDS sidecar."
        ),
        "expectedResult": (
            "Full-brain DWI with Gibbs ringing removed in every axial slice across all 8 volumes, "
            "viewable in full 3-Plane anatomy, matching MRtrix 3.0.8 mrdegibbs."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
    }

    processing_notes = (
        f"Extracted full-brain axial stack z={z0}..{z1-1} ({nz} slices, 2 mm isotropic) and "
        f"{nvol} representative volumes (indices {selected}: 2 b=0 + 3 orthogonal b=1200 + 3 "
        f"orthogonal b=3000) from OpenNeuro ds005577 sub-107_dir-AP_dwi.nii.gz (120x120x75x101, "
        f"86.7 MB, CC0), updating sform/qform origin and SliceTiming consistently while keeping "
        f"SliceEncodingDirection and PartialFourier=1 verbatim."
    )

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=EXAMPLE_ID,
        title="Full-brain 8-volume full-Fourier DWI (OpenNeuro ds005577 sub-107)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": "OpenNeuro ds005577 sub-107_dir-AP_dwi.nii.gz", "url": DWI_S3_URL, "sha256": dwi_sha, "license": "CC0-1.0"},
            {"name": "OpenNeuro ds005577 sub-107_dir-AP_dwi.bval", "url": BVAL_URL, "sha256": bval_sha, "license": "CC0-1.0"},
            {"name": "OpenNeuro ds005577 sub-107_dir-AP_dwi.bvec", "url": BVEC_URL, "sha256": bvec_sha, "license": "CC0-1.0"},
            {"name": "OpenNeuro ds005577 sub-107_dir-AP_dwi.json", "url": JSON_URL, "sha256": json_sha, "license": "CC0-1.0"},
        ],
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=(
            "OpenNeuro ds005577 (Functional and structural differences in adults with dyslexia, "
            "Ghent University Hospital 3T Siemens Prisma fit, CC0-1.0), sub-107 dir-AP DWI."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=REPLACES_BYTES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] {APP_ID}/{EXAMPLE_ID}: {common.format_bytes(prov['totalBytes'])} (shape={sub.shape}, sha={sha[:16]}...)")
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    prepare(args.staging, args.cache)


if __name__ == "__main__":
    main()
