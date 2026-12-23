#!/usr/bin/env python3
"""Prepare a compact, spike-free 36-volume multiband-3 2-shell DWI + PA b0 example for dwicorrect.

Replaces the 188.4 MB 141-volume ds006676-s3p1 bundle with a ~18-23 MB 36-volume subset of
the exact same CC0 OpenNeuro ds006676 sub-001 ses-001 acquisition:
- Removes saturated 65535 artifact voxels via local 3x3x3 non-spike spatial median.
- Selects 36 volumes (4 interspersed b=0 + 16 antipodal-farthest-point b=1000 + 16 b=2000
  directions in chronological order) preserving full spherical coverage across both shells.
- Resamples whole-brain AP DWI and reverse-PE PA b0 identically from 2.0 mm (112x112x72) to
  2.5 mm isotropic (90x90x57, where Z=57 = 19x3 is divisible by MultibandAccelerationFactor=3),
  keeping 100% whole-brain coverage for MindGrab brain masking while cutting size ~9x.
- Preserves MultibandAccelerationFactor=3, PhaseEncodingDirection, and TotalReadoutTime in the
  BIDS JSON sidecars and writes clean spike-free int16 deterministic gzip-9 NIfTIs.
"""

from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.ndimage import zoom

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "dwicorrect"
EXAMPLE_ID = "ds006676-s3p1-compact"
REPLACES_BYTES = 188_392_379

BASE_URL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "ef3e1da9f96a2e79d347333354d8c6bdb68f1f37/dwicorrect/examples/ds006676-sub-001-S3P1"
)

SOURCES = {
    "ap_nii": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-AP_dwi.nii.gz",
        "29908ba3e673bc5a5f2043e34ab953dc9c0809187925e854eea15c643eee10d5",
    ),
    "ap_bval": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-AP_dwi.bval",
        "4fcd721e258084d684a5b0a77bbb66c70d1f2946ae0b7676cda5453ef07c58bf",
    ),
    "ap_bvec": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-AP_dwi.bvec",
        "06fc162b2e0e85fc758fb30967c69c1a5c0f9bf8c4e47af596a38090a4fb3ee6",
    ),
    "ap_json": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-AP_dwi.json",
        "4f25720e611781ed63162bc1d7cb39de34eca5ad81bdb6e425ebfbda565c55a9",
    ),
    "pa_nii": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-PA_dwi.nii.gz",
        "4ea55c0a0fbccc52b5030a310d8f5475e77c17e615e05109450702b5dcde7b04",
    ),
    "pa_bval": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-PA_dwi.bval",
        "9a271f2a916b0b6ee6cecb2426f0b3206ef074578be55d9bc94f6f3fe3ab86aa",
    ),
    "pa_bvec": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-PA_dwi.bvec",
        "f456c1ffc6a33cd5dae1ca90cf499aadeabb167b9e687175a8fc62476833374c",
    ),
    "pa_json": (
        f"{BASE_URL}/sub-001_ses-001_acq-S3P1_dir-PA_dwi.json",
        "9c54e48c3de18c69b8fd8c08deef4151384eb309fc46dfb83a37cbdd856e4e26",
    ),
}

# Target grid: ~2.5 mm whole-brain, Z=57 divisible by MultibandAccelerationFactor=3
TARGET_SHAPE = (90, 90, 57)


def load_nifti(path: Path) -> nib.Nifti1Image:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return nib.Nifti1Image.from_bytes(raw)


def repair_saturated_spikes(vol: np.ndarray, spike_val: int = 65535) -> tuple[np.ndarray, int]:
    """Replace saturated uint16 spike voxels (65535) with local 3x3x3 non-spike spatial median."""
    out = vol.copy()
    coords = np.argwhere(out >= spike_val)
    n_fixed = len(coords)
    if n_fixed == 0:
        return out, 0
    if out.ndim == 3:
        nx, ny, nz = out.shape
        for x, y, z in coords:
            patch = out[
                max(0, x - 1) : min(nx, x + 2),
                max(0, y - 1) : min(ny, y + 2),
                max(0, z - 1) : min(nz, z + 2),
            ]
            valid = patch[patch < spike_val]
            out[x, y, z] = int(np.median(valid)) if valid.size else 0
    else:
        nx, ny, nz, _ = out.shape
        for x, y, z, t in coords:
            patch = out[
                max(0, x - 1) : min(nx, x + 2),
                max(0, y - 1) : min(ny, y + 2),
                max(0, z - 1) : min(nz, z + 2),
                t,
            ]
            valid = patch[patch < spike_val]
            out[x, y, z, t] = int(np.median(valid)) if valid.size else 0
    return out, n_fixed


def farthest_sphere_indices(indices: list[int], bvecs: np.ndarray, k: int) -> list[int]:
    if len(indices) <= k:
        return list(indices)
    vecs = bvecs[:, indices].T.astype(np.float64)
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    vecs = vecs / norms

    chosen_local = [0]
    min_dist = np.full(len(indices), np.inf, dtype=np.float64)
    for _ in range(1, k):
        last = vecs[chosen_local[-1]]
        d = 1.0 - np.abs(vecs @ last)
        min_dist = np.minimum(min_dist, d)
        min_dist[chosen_local] = -1.0
        chosen_local.append(int(np.argmax(min_dist)))
    return [indices[i] for i in chosen_local]


def select_volumes(bvals: np.ndarray, bvecs: np.ndarray) -> list[int]:
    b0_idx = [i for i, b in enumerate(bvals) if b <= 50]
    b1000_idx = [i for i, b in enumerate(bvals) if 700 <= b <= 1300]
    b2000_idx = [i for i, b in enumerate(bvals) if 1700 <= b <= 2300]

    b0_pick = [b0_idx[round(j * (len(b0_idx) - 1) / 3)] for j in range(4)]
    b1000_pick = farthest_sphere_indices(b1000_idx, bvecs, 16)
    b2000_pick = farthest_sphere_indices(b2000_idx, bvecs, 16)
    selected = sorted(set(b0_pick + b1000_pick + b2000_pick))
    if len(selected) != 36:
        raise RuntimeError(f"Expected 36 selected volumes, got {len(selected)}")
    return selected


def resample_3d(vol: np.ndarray, target_shape: tuple[int, int, int]) -> np.ndarray:
    factors = tuple(t / s for t, s in zip(target_shape, vol.shape))
    out = zoom(vol.astype(np.float32), factors, order=1, mode="nearest")
    return np.clip(out, 0.0, None)


def resampled_affine(affine: np.ndarray, src_shape: tuple[int, int, int], dst_shape: tuple[int, int, int]) -> np.ndarray:
    scale = np.array([s / d for s, d in zip(src_shape, dst_shape)], dtype=np.float64)
    aff = np.array(affine, dtype=np.float64, copy=True)
    # Match scipy.ndimage.zoom grid center alignment
    shift = 0.5 * (scale - 1.0)
    aff[:3, 3] = aff[:3, 3] + aff[:3, :3] @ shift
    aff[:3, :3] = aff[:3, :3] @ np.diag(scale)
    return aff


def prepare(staging_root: Path, cache_root: Path) -> Path:
    cache_dir = cache_root / "downloads" / APP_ID
    fetched: dict[str, tuple[Path, str]] = {}
    for key, (url, sha) in SOURCES.items():
        fetched[key] = common.fetch_url(
            url,
            cache_dir=cache_dir,
            filename=Path(url).name,
            expected_sha256=sha,
        )

    ap_img = load_nifti(fetched["ap_nii"][0])
    pa_img = load_nifti(fetched["pa_nii"][0])
    ap_data = np.asarray(ap_img.dataobj)
    pa_data = np.asarray(pa_img.dataobj)

    bvals = np.array([float(x) for x in fetched["ap_bval"][0].read_text().split()], dtype=np.float64)
    bvecs = np.array(
        [[float(x) for x in line.split()] for line in fetched["ap_bvec"][0].read_text().splitlines() if line.strip()],
        dtype=np.float64,
    )
    selected = select_volumes(bvals, bvecs)
    ap_sub = np.asarray(ap_data[:, :, :, selected], dtype=np.uint16)
    pa_sub = np.asarray(pa_data, dtype=np.uint16)

    ap_clean, ap_spikes = repair_saturated_spikes(ap_sub, spike_val=65535)
    pa_clean, pa_spikes = repair_saturated_spikes(pa_sub, spike_val=65535)

    # Resample whole-brain volumes identically to TARGET_SHAPE (~2.5 mm isotropic, Z=57 divisible by MB=3)
    ap_res = np.empty((*TARGET_SHAPE, len(selected)), dtype=np.float32)
    for t in range(len(selected)):
        ap_res[:, :, :, t] = resample_3d(ap_clean[:, :, :, t], TARGET_SHAPE)
    pa_res = resample_3d(pa_clean, TARGET_SHAPE)

    # Fit cleanly into standard signed int16 (scl_slope=2.0 if peak > 32760, else 1.0)
    peak = float(max(ap_res.max(), pa_res.max()))
    if peak <= 32760.0:
        slope = 1.0
        ap_out = np.rint(ap_res).astype(np.int16)
        pa_out = np.rint(pa_res).astype(np.int16)
    else:
        slope = 2.0
        ap_out = np.clip(np.rint(ap_res / slope), 0, 32767).astype(np.int16)
        pa_out = np.clip(np.rint(pa_res / slope), 0, 32767).astype(np.int16)

    new_aff = resampled_affine(ap_img.affine, ap_clean.shape[:3], TARGET_SHAPE)

    bundle_dir = staging_root / "examples-wave2" / APP_ID / EXAMPLE_ID
    bundle_dir.mkdir(parents=True, exist_ok=True)

    tr = float(ap_img.header["pixdim"][4])
    ap_name = "sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.nii.gz"
    ap_bval_name = "sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.bval"
    ap_bvec_name = "sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.bvec"
    ap_json_name = "sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.json"

    pa_name = "sub-001_ses-001_acq-S3P1_dir-PA_desc-36vol_dwi.nii.gz"
    pa_bval_name = "sub-001_ses-001_acq-S3P1_dir-PA_desc-36vol_dwi.bval"
    pa_bvec_name = "sub-001_ses-001_acq-S3P1_dir-PA_desc-36vol_dwi.bvec"
    pa_json_name = "sub-001_ses-001_acq-S3P1_dir-PA_desc-36vol_dwi.json"

    ap_bytes, _ = common.save_nifti_deterministic(
        bundle_dir / ap_name,
        ap_out,
        new_aff,
        xyzt_units=("mm", "sec"),
        tr=tr,
        dtype=np.int16,
        scl_slope=slope,
        scl_inter=0.0,
        compresslevel=9,
    )
    pa_bytes, _ = common.save_nifti_deterministic(
        bundle_dir / pa_name,
        pa_out,
        new_aff,
        xyzt_units=("mm", None),
        dtype=np.int16,
        scl_slope=slope,
        scl_inter=0.0,
        compresslevel=9,
    )

    bvals_sel = [round(bvals[i]) for i in selected]
    (bundle_dir / ap_bval_name).write_text(" ".join(str(b) for b in bvals_sel) + "\n", encoding="utf-8")
    bvec_lines = [" ".join(f"{bvecs[row, i]:.6g}" for i in selected) for row in range(3)]
    (bundle_dir / ap_bvec_name).write_text("\n".join(bvec_lines) + "\n", encoding="utf-8")

    (bundle_dir / pa_bval_name).write_bytes(fetched["pa_bval"][0].read_bytes())
    (bundle_dir / pa_bvec_name).write_bytes(fetched["pa_bvec"][0].read_bytes())

    ap_meta = json.loads(fetched["ap_json"][0].read_text(encoding="utf-8"))
    ap_meta["MultibandAccelerationFactor"] = 3
    ap_meta.pop("SliceTiming", None)  # Original sidecar had no SliceTiming; MB=3 declared explicitly
    (bundle_dir / ap_json_name).write_text(json.dumps(ap_meta, indent=2) + "\n", encoding="utf-8")

    pa_meta = json.loads(fetched["pa_json"][0].read_text(encoding="utf-8"))
    pa_meta.pop("SliceTiming", None)
    (bundle_dir / pa_json_name).write_text(json.dumps(pa_meta, indent=2) + "\n", encoding="utf-8")

    files_spec = [
        {"role": "image", "name": ap_name},
        {"role": "bval", "name": ap_bval_name},
        {"role": "bvec", "name": ap_bvec_name},
        {"role": "sidecar", "name": ap_json_name},
        {"role": "image", "name": pa_name},
        {"role": "bval", "name": pa_bval_name},
        {"role": "bvec", "name": pa_bvec_name},
        {"role": "sidecar", "name": pa_json_name},
    ]

    suggested = {
        "id": EXAMPLE_ID,
        "label": "Multiband 3 DWI with PA b0, 36-volume 2-shell subset (ds006676)",
        "description": (
            "OpenNeuro ds006676 sub-001 ses-001 (CC0; Zhang et al., Hum Brain Mapp 2025): "
            "spike-free 36-volume 2-shell subset (4 b0, 16 at b = 1000, 16 at b = 2000; "
            "whole-brain 90x90x57 at ~2.5 mm isotropic, multiband 3) in AP, paired with the "
            "matching reverse-PE PA b0."
        ),
        "expectedResult": (
            "A corrected 36-volume series with rotated b-vectors, susceptibility field estimated "
            "from the PA b0 via PyHySCO, per-volume motion confounds, and multiband outlier checks."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "files": {
                ap_name: "dwi",
                ap_bval_name: "bval",
                ap_bvec_name: "bvec",
                ap_json_name: "sidecar",
                pa_name: None,
                pa_bval_name: None,
                pa_bvec_name: None,
                pa_json_name: None,
            },
            "reason": (
                "The reverse phase-encoding run is left out: the operation takes a reverse b0 image "
                "without b-values, so this run corrects motion and eddy currents without a susceptibility field."
            ),
        },
    }

    processing_notes = (
        f"Subset OpenNeuro ds006676 sub-001 ses-001 acq-S3P1 AP DWI (112x112x72x141, 188.4 MB) to "
        f"36 volumes (4 interspersed b=0 + 16 antipodal-farthest-point b=1000 + 16 b=2000 directions "
        f"in chronological order: indices {selected}), repaired {ap_spikes} AP and {pa_spikes} PA "
        f"saturated 65535 spike voxels via local 3x3x3 non-spike spatial medians, resampled both "
        f"whole-brain AP DWI and reverse-PE PA b0 identically with trilinear interpolation to "
        f"{TARGET_SHAPE[0]}x{TARGET_SHAPE[1]}x{TARGET_SHAPE[2]} (~2.5 mm isotropic, Z=57 divisible "
        f"by MultibandAccelerationFactor=3), stored as clean int16 (scl_slope={slope}) with "
        f"deterministic gzip-9, and kept MultibandAccelerationFactor=3, PhaseEncodingDirection, and "
        f"TotalReadoutTime in the BIDS JSON sidecars."
    )

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=EXAMPLE_ID,
        title="Multiband 3 2-shell DWI + PA b0 compact 36-volume subset (OpenNeuro ds006676)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {
                "name": f"ds006676 {Path(SOURCES[k][0]).name}",
                "url": SOURCES[k][0],
                "sha256": fetched[k][1],
                "license": "CC0-1.0",
            }
            for k in SOURCES
        ],
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=(
            "Zhang et al., Human Brain Mapping (2025), OpenNeuro ds006676 "
            "(sub-001 ses-001 acq-S3P1 AP DWI and PA b0, CC0-1.0)."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=REPLACES_BYTES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(
        f"[OK] {APP_ID}/{EXAMPLE_ID}: {common.format_bytes(prov['totalBytes'])} "
        f"(shape={ap_out.shape}, AP={common.format_bytes(ap_bytes)}, PA={common.format_bytes(pa_bytes)}, "
        f"spikes fixed AP={ap_spikes}/PA={pa_spikes}, slope={slope})"
    )
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    prepare(args.staging, args.cache)


if __name__ == "__main__":
    main()
