#!/usr/bin/env python3
"""Prepare compact 20 um/px CC0 NextBrain H&E and LFB histology-to-MRI bundles for histo2mri.

Replaces the 199.3 MB (H&E) and 271.2 MB (LFB) 4 um raw-slide bundles with pre-downsampled
20 um/px versions (~12-16 MB total each, slides ~4-7 MB each):
- Exact 5x5 box-average downsampling of each 4 um slide to 20 um/px, matching
  CLEANSLIDE_MAX_WORKING_UM = 20 (working_factor = floor(20/4) = 5) in browser-run.js.
- Written as 8-bit unsigned interleaved RGB single-page baseline TIFF with Deflate (codec 8)
  and horizontal differencing predictor (predictor=2), rowsperstrip=64, and exact TIFF
  resolution tags (1270 px/inch = 20 um/px) — strictly matching the codecs accepted by
  packages/histo2mri/src/slide-tile-source.js (uncompressed or Deflate, predictor 1 or 2).
- Tightly crops zero-padding around the hemisphere brain mask (4-voxel margin) updating both
  MRI and brain-mask affines identically, storing MRI as scaled int16 (scl_slope=0.01,
  precision < 0.005 intensity units) and brain mask as uint8.
"""

from __future__ import annotations

import argparse
import gzip
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
import tifffile

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "histo2mri"
BASE_URL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "49a65723680470a0aa8d2e2671bb40aaaa4b589e/examples/histo2mri"
)

CASES = [
    {
        "src_id": "nextbrain-nbex919-he",
        "example_id": "nextbrain-nbex919-he-20um",
        "label": "H&E section at 20 µm, block P2.3 (NextBrain NB_EX9-19)",
        "title": "NextBrain H&E section P2.3 at 20 um/px + pseudo-T1 MRI (NB_EX9-19)",
        "stain_label": "H&E",
        "block_desc": "block P2.3, section 06",
        "hemisphere": "NB_EX9-19",
        "threshold": "235",
        "replaces_bytes": 199_281_715,
        "mri_name": "sub-NBEX919_T1w.nii.gz",
        "mri_sha": "0c817f0d6341f7941799757b08789964ae626fcd898aedfdd500244571207393",
        "mask_name": "sub-NBEX919_desc-brain_mask.nii.gz",
        "mask_sha": "4fc940743e687f3f0fbb54347c7abf2ab3a989c5f7ffe63e6f13dde27064f00f",
        "tif_name": "sub-NBEX919_sample-P2306_stain-HE_BF.tif",
        "tif_sha": "c1b9731bbd49d12ee151bb07256abc6d7d1b5594718a68de097a2dc3fc84b242",
        "out_tif_name": "sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF.tif",
    },
    {
        "src_id": "nextbrain-nbp5716-lfb",
        "example_id": "nextbrain-nbp5716-lfb-20um",
        "label": "LFB section at 20 µm, block P3.1 (NextBrain NB_P57-16)",
        "title": "NextBrain LFB section P3.1 at 20 um/px + pseudo-T1 MRI (NB_P57-16)",
        "stain_label": "Luxol fast blue",
        "block_desc": "block P3.1, section 09",
        "hemisphere": "NB_P57-16",
        "threshold": "240",
        "replaces_bytes": 271_236_585,
        "mri_name": "sub-NBP5716_T1w.nii.gz",
        "mri_sha": "f118b62166dda50adb094b7c37808116c54f4d535348318d76ff014052c706a6",
        "mask_name": "sub-NBP5716_desc-brain_mask.nii.gz",
        "mask_sha": "05253e1e56228210279a3a1e7b293796e4d0695fd1f5e248fc1d72bbbba72a32",
        "tif_name": "sub-NBP5716_sample-P3109_stain-LFB_BF.tif",
        "tif_sha": "c17f44cb9969f81ce32c091fec86537a8c2189c6e4e3b82277e89a2ec751c002",
        "out_tif_name": "sub-NBP5716_sample-P3109_stain-LFB_desc-20um_BF.tif",
    },
]

DOWNSAMPLE_FACTOR = 5  # 4 um -> 20 um (exact cleanslide working_factor)


def load_nifti(path: Path) -> nib.Nifti1Image:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return nib.Nifti1Image.from_bytes(raw)


def box_downsample_5x_rgb(img: np.ndarray, factor: int = DOWNSAMPLE_FACTOR) -> np.ndarray:
    """Exact factor x factor box-average matching cleanslide's working_factor downsampling."""
    h, w, _c = img.shape
    nh = h // factor
    nw = w // factor
    cropped = img[: nh * factor, : nw * factor, :3]
    blocks = cropped.reshape(nh, factor, nw, factor, 3)
    # Exact rounded mean per 5x5 block
    averaged = (blocks.sum(axis=(1, 3), dtype=np.uint32) + (factor * factor) // 2) // (factor * factor)
    return averaged.astype(np.uint8)


def prepare_case(case: dict, staging_root: Path, cache_dir: Path) -> Path:
    src_base = f"{BASE_URL}/{case['src_id']}"
    mri_url = f"{src_base}/{case['mri_name']}"
    mask_url = f"{src_base}/{case['mask_name']}"
    tif_url = f"{src_base}/{case['tif_name']}"

    mri_path, mri_sha = common.fetch_url(
        mri_url, cache_dir=cache_dir, filename=case["mri_name"], expected_sha256=case["mri_sha"]
    )
    mask_path, mask_sha = common.fetch_url(
        mask_url, cache_dir=cache_dir, filename=case["mask_name"], expected_sha256=case["mask_sha"]
    )
    tif_path, tif_sha = common.fetch_url(
        tif_url, cache_dir=cache_dir, filename=case["tif_name"], expected_sha256=case["tif_sha"]
    )

    # 1. Downsample histology TIFF 5x -> 20 um/px
    raw_rgb = tifffile.imread(tif_path)
    orig_h, orig_w = raw_rgb.shape[:2]
    ds_rgb = box_downsample_5x_rgb(raw_rgb, DOWNSAMPLE_FACTOR)
    ds_h, ds_w = ds_rgb.shape[:2]
    del raw_rgb

    bundle_dir = staging_root / "examples-wave2" / APP_ID / case["example_id"]
    bundle_dir.mkdir(parents=True, exist_ok=True)

    out_tif = bundle_dir / case["out_tif_name"]
    # 20 um/px = 1270 pixels per inch (25400 / 20 = 1270)
    # Deflate (codec 8) + predictor=2, striped 8-bit contiguous RGB (supported by TiffSlideSource + geotiff)
    tifffile.imwrite(
        out_tif,
        ds_rgb,
        photometric="rgb",
        planarconfig="contig",
        compression="zlib",
        compressionargs={"level": 9},
        predictor=True,
        rowsperstrip=64,
        resolution=(1270, 1270),
        resolutionunit="INCH",
        metadata=None,
    )

    # 2. Tightly crop MRI and brain mask identically (4-voxel margin around non-zero brain)
    mri_img = load_nifti(mri_path)
    mask_img = load_nifti(mask_path)
    mri_data = np.asarray(mri_img.dataobj, dtype=np.float32)
    mask_data = (np.asarray(mask_img.dataobj) > 0.5).astype(np.uint8)
    if mri_data.shape != mask_data.shape:
        raise ValueError(f"MRI {mri_data.shape} and mask {mask_data.shape} shapes differ")

    nz = np.argwhere((mask_data > 0) | (mri_data > 0))
    pad = 4
    mins = np.maximum(0, nz.min(axis=0) - pad)
    maxs = np.minimum(np.array(mri_data.shape) - 1, nz.max(axis=0) + pad)
    x0, y0, z0 = int(mins[0]), int(mins[1]), int(mins[2])
    x1, y1, z1 = int(maxs[0]) + 1, int(maxs[1]) + 1, int(maxs[2]) + 1

    mri_crop = mri_data[x0:x1, y0:y1, z0:z1]
    mask_crop = mask_data[x0:x1, y0:y1, z0:z1]

    new_aff = np.array(mri_img.affine, dtype=np.float64, copy=True)
    new_aff[:3, 3] = new_aff[:3, 3] + new_aff[:3, :3] @ np.array([x0, y0, z0], dtype=np.float64)

    # Store MRI as scaled int16 (scl_slope=0.01 -> <0.005 error on 0..186 range) for ~3x smaller file
    scale = 100.0
    if float(mri_crop.max()) * scale > 32760.0:
        scale = 32760.0 / float(mri_crop.max())
    mri_int16 = np.clip(np.rint(mri_crop * scale), 0, 32767).astype(np.int16)

    mri_bytes, _ = common.save_nifti_deterministic(
        bundle_dir / case["mri_name"],
        mri_int16,
        new_aff,
        xyzt_units=("mm", None),
        dtype=np.int16,
        scl_slope=1.0 / scale,
        scl_inter=0.0,
        compresslevel=9,
    )
    mask_bytes, _ = common.save_nifti_deterministic(
        bundle_dir / case["mask_name"],
        mask_crop,
        new_aff,
        xyzt_units=("mm", None),
        dtype=np.uint8,
        scl_slope=1.0,
        scl_inter=0.0,
        compresslevel=9,
    )
    tif_bytes = out_tif.stat().st_size

    files_spec = [
        {"role": "mri", "name": case["mri_name"]},
        {"role": "brain-mask", "name": case["mask_name"]},
        {"role": "section", "name": case["out_tif_name"]},
    ]

    suggested = {
        "id": case["example_id"],
        "label": case["label"],
        "description": (
            f"Coronal {case['stain_label']} section ({case['block_desc']}) from NextBrain "
            f"hemisphere {case['hemisphere']}, pre-downsampled 5x from 4 µm to 20 µm/px "
            f"(matching cleanslide's browser working resolution), paired with the 0.4 mm "
            f"pseudo-T1 MRI and SynthSeg brain mask (NextBrain, Casamitjana et al. 2025, CC0 1.0)."
        ),
        "expectedResult": (
            f"Fills the mounting (coronal, 0°, flip x), 20 µm pixel size, and cleanslide "
            f"background threshold {case['threshold']}; Run in browser registers the section "
            f"directly in seconds or exports the histo2mri register command."
        ),
        "license": "CC0-1.0",
        "parameters": {
            "cleanslide": True,
            "ransacSampleSize": 3,
        },
        "files": [
            {"role": "mri", "name": case["mri_name"], "license": "CC0-1.0"},
            {"role": "brain-mask", "name": case["mask_name"], "license": "CC0-1.0"},
            {"role": "section", "name": case["out_tif_name"], "license": "CC0-1.0"},
        ],
        "automation": {
            "roles": {"brain-mask": "brainMask"},
            "parameters": {
                "orientation": "coronal",
                "rotation": 0,
                "flip": "x",
                "pixelSizeUm": [20],
                "backgroundThreshold": case["threshold"],
                "profile": "default",
            },
        },
    }

    processing_notes = (
        f"Box-averaged {case['tif_name']} ({orig_w}x{orig_h} at 4 um/px) by exact 5x5 blocks to "
        f"{ds_w}x{ds_h} at 20 um/px (matching CLEANSLIDE_MAX_WORKING_UM=20) and wrote 8-bit RGB "
        f"Deflate-9 predictor=2 striped TIFF (1270 DPI = 20 um/px; {common.format_bytes(tif_bytes)}). "
        f"Tightly cropped {case['mri_name']} and {case['mask_name']} identically to "
        f"x={x0}:{x1}, y={y0}:{y1}, z={z0}:{z1} ({mri_int16.shape}), updating sform/qform origin, "
        f"storing MRI as scaled int16 (scl_slope={1.0/scale:.6f}) and mask as uint8."
    )

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=case["example_id"],
        title=case["title"],
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": case["mri_name"], "url": mri_url, "sha256": mri_sha, "license": "CC0-1.0"},
            {"name": case["mask_name"], "url": mask_url, "sha256": mask_sha, "license": "CC0-1.0"},
            {"name": case["tif_name"], "url": tif_url, "sha256": tif_sha, "license": "CC0-1.0"},
        ],
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=(
            "Casamitjana A, Mancini M, Robinson E, Peter L, Annunziata R, Aljabar P, Iglesias JE. "
            "A next-generation, histological atlas of the human brain and its application to "
            "automated brain MRI segmentation (NextBrain, 2025, CC0-1.0)."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=case["replaces_bytes"],
    )
    prov = common.verify_bundle(bundle_dir)
    print(
        f"[OK] {APP_ID}/{case['example_id']}: {common.format_bytes(prov['totalBytes'])} "
        f"(slide={common.format_bytes(tif_bytes)} {ds_w}x{ds_h}, mri={common.format_bytes(mri_bytes)}, "
        f"mask={common.format_bytes(mask_bytes)})"
    )
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    cache_dir = args.cache / "downloads" / APP_ID
    for case in CASES:
        prepare_case(case, args.staging, cache_dir)


if __name__ == "__main__":
    main()
