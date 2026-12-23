#!/usr/bin/env python3
"""Prepare compact, real CC0 TOF-MRA and T2*/SWI vessel segmentation examples for vesselboost.

Replaces the 28.4 MB full-head Lausanne TOF scan with two compact 3-6 MB real 3T CC0 examples:
1. lausanne-tof-cow: Exact 192x192x64 Circle-of-Willis crop (x=80..271, y=112..303, z=36..99)
   of OpenNeuro ds003949 sub-000 TOF-MRA (CC0), matching apps/vesselboost/test/tof-crop.mjs
   (validated at Dice 1.0000 against upstream VesselBoost manual_0429).
2. ds007522-t2star: Compact cerebral crop of OpenNeuro ds007522 sub-HML0096 ses-01 echo-4
   T2*-weighted GRE magnitude (TE 18.4 ms, 3T, CC0), exercising VesselBoost's dedicated
   T2*/SWI model (vesselboost-t2s.onnx).
"""

from __future__ import annotations

import argparse
import gzip
import sys
from pathlib import Path

import nibabel as nib
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "vesselboost"

TOF_URL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "0a35af062d07f36ff2935f8c1454e1ca2f80da86/examples/vesselboost/lausanne-tof/"
    "sub-000_ses-20110101_angio.nii.gz"
)
TOF_SHA256 = "8e1e772825aafbdf898e0c06e9482640098d9722514b59566957bc3ff22cc2b2"
TOF_REPLACES_BYTES = 28_408_253

T2S_URL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "af8a31737588a1b4e5faa89c44a04084c94d98f7/aria-report/examples/"
    "sub-HML0096_ses-01_echo-4_T2starw.nii.gz"
)
T2S_SHA256 = "fb7a554f0b979e2c66f09e91b2c18f48ed28f331f0923b89c70e0516a16c3152"


def load_nifti(path: Path) -> nib.Nifti1Image:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return nib.Nifti1Image.from_bytes(raw)


def crop_affine(affine: np.ndarray, start: tuple[int, int, int]) -> np.ndarray:
    aff = np.array(affine, dtype=np.float64, copy=True)
    aff[:3, 3] = aff[:3, 3] + aff[:3, :3] @ np.array(start, dtype=np.float64)
    return aff


def prepare_tof(staging_root: Path, cache_dir: Path) -> Path:
    src_path, src_sha = common.fetch_url(
        TOF_URL,
        cache_dir=cache_dir,
        filename="sub-000_ses-20110101_angio.nii.gz",
        expected_sha256=TOF_SHA256,
    )
    img = load_nifti(src_path)
    data = np.asarray(img.dataobj)

    # Exact Circle-of-Willis coordinates from apps/vesselboost/test/tof-crop.mjs
    x0, y0, z0 = 80, 112, 36
    cx, cy, cz = 192, 192, 64
    cropped = np.asarray(data[x0 : x0 + cx, y0 : y0 + cy, z0 : z0 + cz], dtype=np.int16)
    if int(cropped.min()) < 0 or int(cropped.max()) != int(data[x0 : x0 + cx, y0 : y0 + cy, z0 : z0 + cz].max()):
        raise ValueError("Unexpected value clipping when casting TOF crop to int16")
    new_aff = crop_affine(img.affine, (x0, y0, z0))

    example_id = "lausanne-tof-cow"
    bundle_dir = staging_root / "examples-wave2" / APP_ID / example_id
    out_name = "sub-000_ses-20110101_desc-cow_angio.nii.gz"
    _nbytes, sha = common.save_nifti_deterministic(
        bundle_dir / out_name,
        cropped,
        new_aff,
        xyzt_units=("mm", None),
        dtype=np.int16,
    )

    suggested = {
        "id": example_id,
        "label": "TOF-MRA Circle of Willis crop (Lausanne, 3T)",
        "description": (
            "192x192x64 Circle-of-Willis slab (0.47x0.47x0.70 mm) cropped from the CC0 3T "
            "TOF-MRA scan of control subject sub-000 in OpenNeuro ds003949. Use the Default "
            "(TOF MRA) model for fast browser vessel segmentation."
        ),
        "expectedResult": (
            "Segments the Circle of Willis and proximal cerebral arteries (~34,000 vessel voxels, "
            "matching upstream VesselBoost manual_0429) as a downloadable binary NIfTI mask."
        ),
        "license": "CC0-1.0",
        "files": [{"role": "image", "name": out_name}],
        "automation": {
            "parameters": {
                "model": "manual",
                "downsample": 1,
                "biasCorrection": True,
                "denoise": "none",
            }
        },
    }

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=example_id,
        title="Lausanne 3T TOF-MRA Circle of Willis crop (OpenNeuro ds003949)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {
                "name": "OpenNeuro ds003949 sub-000 TOF-MRA (mirrored in neurodeskorg/webapps)",
                "url": TOF_URL,
                "sha256": src_sha,
                "license": "CC0-1.0",
            }
        ],
        files_spec=[{"role": "image", "name": out_name}],
        processing_notes=(
            f"Cropped OpenNeuro ds003949 sub-000_ses-20110101_angio.nii.gz (350x448x160, int32, "
            f"28.4 MB) to voxels x={x0}..{x0+cx-1}, y={y0}..{y0+cy-1}, z={z0}..{z0+cz-1} "
            f"(192x192x64 Circle-of-Willis slab matching apps/vesselboost/test/tof-crop.mjs), "
            f"updating the sform/qform origin identically and storing losslessly as int16 "
            f"(values 0..{int(cropped.max())}) with deterministic gzip."
        ),
        citation=(
            "Di Noto T, Marie G, Tourbier S, Alemán-Gómez Y, Esteban O, Saliou G, Cuadra MB, "
            "Hagmann P, Richiardi J. Towards automated brain aneurysm detection in TOF-MRA: "
            "Open data, weak labels, and anatomical knowledge. Neuroinformatics (2022), "
            "OpenNeuro ds003949 (CC0-1.0)."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=TOF_REPLACES_BYTES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] {APP_ID}/{example_id}: {common.format_bytes(prov['totalBytes'])} (sha={sha[:16]}...)")
    return bundle_dir


def prepare_t2s(staging_root: Path, cache_dir: Path) -> Path:
    src_path, src_sha = common.fetch_url(
        T2S_URL,
        cache_dir=cache_dir,
        filename="sub-HML0096_ses-01_echo-4_T2starw.nii.gz",
        expected_sha256=T2S_SHA256,
    )
    img = load_nifti(src_path)
    data = np.asarray(img.dataobj, dtype=np.float32)

    # Tight cerebral slab around brain parenchyma (centered in x/y, 64 axial slices covering cerebrum)
    nx, ny, nz = data.shape  # 384 x 384 x 88 (0.52 x 0.52 x 1.8 mm)
    # Locate brain center of mass from foreground voxels
    pos = data > np.percentile(data[data > 0], 40)
    coords = np.argwhere(pos)
    cx_mid, cy_mid, cz_mid = np.round(coords.mean(axis=0)).astype(int)
    sx, sy, sz = 256, 288, 64
    x0 = int(np.clip(cx_mid - sx // 2, 0, nx - sx))
    y0 = int(np.clip(cy_mid - sy // 2, 0, ny - sy))
    z0 = int(np.clip(cz_mid - sz // 2, 0, nz - sz))

    slab = data[x0 : x0 + sx, y0 : y0 + sy, z0 : z0 + sz]
    # Preserve exact dynamic range as scaled int16 (max ~462 -> integer scale 50x gives <0.01 precision)
    scale = 50.0
    if float(slab.max()) * scale > 32760.0:
        scale = 32760.0 / float(slab.max())
    quant = np.clip(np.round(slab * scale), 0, 32767).astype(np.int16)
    new_aff = crop_affine(img.affine, (x0, y0, z0))

    example_id = "ds007522-t2star"
    bundle_dir = staging_root / "examples-wave2" / APP_ID / example_id
    out_name = "sub-HML0096_ses-01_echo-4_desc-brain_T2starw.nii.gz"
    _nbytes, sha = common.save_nifti_deterministic(
        bundle_dir / out_name,
        quant,
        new_aff,
        xyzt_units=("mm", None),
        dtype=np.int16,
        scl_slope=1.0 / scale,
        scl_inter=0.0,
    )

    suggested = {
        "id": example_id,
        "label": "T2*-weighted brain GRE magnitude (ds007522, 3T)",
        "description": (
            "Real 3T brain T2*-weighted gradient-echo magnitude scan (TE 18.4 ms, 0.52x0.52x1.8 mm, "
            "256x288x64 cerebral FOV) from OpenNeuro ds007522 sub-HML0096 (CC0). Select the "
            "T2* / SWI model to segment cerebral veins."
        ),
        "expectedResult": (
            "A downloadable cerebral vessel mask from the T2* / SWI VesselBoost model overlaid "
            "on the 3T T2*-weighted brain magnitude image."
        ),
        "license": "CC0-1.0",
        "files": [{"role": "image", "name": out_name}],
        "automation": {
            "parameters": {
                "model": "t2s",
                "downsample": 1,
                "biasCorrection": True,
                "denoise": "none",
            }
        },
    }

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=example_id,
        title="3T brain T2*-weighted GRE magnitude crop (OpenNeuro ds007522)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {
                "name": "OpenNeuro ds007522 sub-HML0096 ses-01 echo-4 T2starw (mirrored in neurodeskorg/webapps)",
                "url": T2S_URL,
                "sha256": src_sha,
                "license": "CC0-1.0",
            }
        ],
        files_spec=[{"role": "image", "name": out_name}],
        processing_notes=(
            f"Cropped OpenNeuro ds007522 sub-HML0096_ses-01_echo-4_T2starw.nii.gz (384x384x88, "
            f"float32, 11.4 MB) to cerebral FOV x={x0}..{x0+sx-1}, y={y0}..{y0+sy-1}, "
            f"z={z0}..{z0+sz-1} ({sx}x{sy}x{sz}), preserving world affine and storing as scaled "
            f"int16 (scl_slope={1.0/scale:.6f}, precision < 0.02 intensity units) with deterministic gzip."
        ),
        citation=(
            "OpenNeuro ds007522 (Healthy Aging Longitudinal Brain MRI, CC0-1.0), "
            "sub-HML0096 ses-01 echo-4 T2starw."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=None,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] {APP_ID}/{example_id}: {common.format_bytes(prov['totalBytes'])} (sha={sha[:16]}...)")
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    cache_dir = args.cache / "downloads" / APP_ID
    prepare_tof(args.staging, cache_dir)
    prepare_t2s(args.staging, cache_dir)


if __name__ == "__main__":
    main()
