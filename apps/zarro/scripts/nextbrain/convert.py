#!/usr/bin/env python3
"""Convert OpenNeuro ds007677 (NextBrain / BUNGEE-TOOLS) NIfTI volumes to OME-Zarr v3 (NGFF 0.5).

Usage:
  python convert.py --input-dir /storage/tmp/nextbrain-raw \
                    --output-dir /storage/tmp/nextbrain-zarr \
                    --example-dir /storage/tmp/nextbrain-example \
                    --subjects sub-01 sub-02 sub-03 sub-04 sub-05
"""

from __future__ import annotations

import argparse
import gc
import hashlib
import json
import math
import shutil
import time
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from scipy.ndimage import affine_transform
import zarr
from zarr.codecs import GzipCodec

OPENNEURO_DOI = "10.18112/openneuro.ds007677.v1.0.0"
OPENNEURO_COMMIT = "2f44d6c6a243e86ab2d9a102cce2c7f650856cf4"
UCL_COLLECTION_DOI = "10.5522/04/24243835.v1"
PAPER_DOI = "10.1038/s41586-025-09708-2"

SUBJECT_LABELS = {
    "sub-01": "Case 1 (sub-01)",
    "sub-02": "Case 2 (sub-02)",
    "sub-03": "Case 3 (sub-03)",
    "sub-04": "Case 4 (sub-04)",
    "sub-05": "Case 5 (sub-05)",
}

PAD_MULTIPLE = 16
INNER_CHUNK = 64
SHARD_EDGE = 256
GZIP_LEVEL = 5


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(4 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def ceil_multiple(n: int, m: int) -> int:
    return ((n + m - 1) // m) * m


def parse_freesurfer_lut(lut_path: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Parse FreeSurfer LUT into NGFF 0.5 image-label colors and properties."""
    colors: list[dict[str, Any]] = []
    properties: list[dict[str, Any]] = []
    for raw in lut_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 5:
            continue
        label_id = int(parts[0])
        name = parts[1]
        r, g, b = int(parts[2]), int(parts[3]), int(parts[4])
        alpha = 0 if label_id == 0 else 255
        colors.append({"label-value": label_id, "rgba": [r, g, b, alpha]})
        properties.append({"label-value": label_id, "name": name})
    return colors, properties


def downsample_box2_rgb(arr: np.ndarray) -> np.ndarray:
    """2x2x2 mean downsample of (3, Z, Y, X) uint8 array (dims divisible by 2)."""
    c, z, y, x = arr.shape
    out = (
        arr.reshape(c, z // 2, 2, y // 2, 2, x // 2, 2)
        .astype(np.uint16)
        .sum(axis=(2, 4, 6))
    )
    return ((out + 4) // 8).astype(np.uint8)


def downsample_box2_u16(arr: np.ndarray) -> np.ndarray:
    """2x2x2 mean downsample of (Z, Y, X) uint16 array (dims divisible by 2)."""
    z, y, x = arr.shape
    out = (
        arr.reshape(z // 2, 2, y // 2, 2, x // 2, 2)
        .astype(np.uint32)
        .sum(axis=(1, 3, 5))
    )
    return ((out + 4) // 8).astype(np.uint16)


def downsample_nearest2_u16(arr: np.ndarray) -> np.ndarray:
    """Deterministic 2x2x2 nearest subsample for categorical label maps."""
    return np.ascontiguousarray(arr[::2, ::2, ::2])


def write_multiscale_store(
    out_path: Path,
    name: str,
    levels_data: list[np.ndarray],
    spacings_mm: list[float],
    origin_xyz_mm: np.ndarray,
    base_spacing_mm: float,
    is_rgb: bool,
    provenance: dict[str, Any],
    image_label: dict[str, Any] | None = None,
    use_sharding: bool = True,
) -> dict[str, Any]:
    if out_path.exists():
        shutil.rmtree(out_path)

    root = zarr.open_group(str(out_path), mode="w", zarr_format=3)
    axes: list[dict[str, Any]] = []
    if is_rgb:
        axes.append({"name": "c", "type": "channel"})
    axes.extend(
        [
            {"name": "z", "type": "space", "unit": "millimeter"},
            {"name": "y", "type": "space", "unit": "millimeter"},
            {"name": "x", "type": "space", "unit": "millimeter"},
        ]
    )
    dim_names = ["c", "z", "y", "x"] if is_rgb else ["z", "y", "x"]
    datasets: list[dict[str, Any]] = []

    for idx, (arr, sp) in enumerate(zip(levels_data, spacings_mm)):
        factor = sp / base_spacing_mm
        if image_label is not None:
            # Nearest-neighbor decimation (::2) keeps index 0 at the base origin.
            shift_mm = 0.0
        else:
            shift_mm = (factor - 1.0) * base_spacing_mm * 0.5
        tx, ty, tz = (origin_xyz_mm + shift_mm).tolist()
        if is_rgb:
            scale = [1.0, float(sp), float(sp), float(sp)]
            translation = [0.0, float(tz), float(ty), float(tx)]
            spatial_shape = arr.shape[1:]
        else:
            scale = [float(sp), float(sp), float(sp)]
            translation = [float(tz), float(ty), float(tx)]
            spatial_shape = arr.shape

        datasets.append(
            {
                "path": str(idx),
                "coordinateTransformations": [
                    {"type": "scale", "scale": scale},
                    {"type": "translation", "translation": translation},
                ],
            }
        )

        # Use sharding on levels that span multiple 64^3 inner chunks; keep coarse
        # overview levels unsharded for single-request startup without suffix preflights.
        needs_sharding = use_sharding and any(d > INNER_CHUNK * 2 for d in spatial_shape)
        if use_sharding:
            c_spatial = tuple(min(INNER_CHUNK, d) for d in spatial_shape)
        else:
            # Unsharded offline example: single chunk per level
            c_spatial = tuple(spatial_shape)

        chunks = (3, *c_spatial) if is_rgb else c_spatial
        kwargs: dict[str, Any] = {
            "shape": arr.shape,
            "chunks": chunks,
            "dtype": str(arr.dtype),
            "fill_value": 0,
            "compressors": GzipCodec(level=GZIP_LEVEL),
            "dimension_names": dim_names,
        }
        if needs_sharding:
            s_spatial = tuple(
                min(SHARD_EDGE, ceil_multiple(d, c)) for d, c in zip(spatial_shape, c_spatial)
            )
            kwargs["shards"] = (3, *s_spatial) if is_rgb else s_spatial

        zarr_arr = root.create_array(str(idx), **kwargs)
        zarr_arr[:] = arr

    ome_attrs: dict[str, Any] = {
        "version": "0.5",
        "multiscales": [
            {
                "name": name,
                "axes": axes,
                "datasets": datasets,
                "type": "nearest" if image_label is not None else "mean",
            }
        ],
    }
    if is_rgb:
        ome_attrs["omero"] = {
            "name": name,
            "version": "0.5",
            "channels": [
                {
                    "label": "R",
                    "color": "FF0000",
                    "active": True,
                    "window": {"start": 0, "end": 255, "min": 0, "max": 255},
                },
                {
                    "label": "G",
                    "color": "00FF00",
                    "active": True,
                    "window": {"start": 0, "end": 255, "min": 0, "max": 255},
                },
                {
                    "label": "B",
                    "color": "0000FF",
                    "active": True,
                    "window": {"start": 0, "end": 255, "min": 0, "max": 255},
                },
            ],
            "rdefs": {"model": "color"},
        }
    if image_label is not None:
        ome_attrs["image-label"] = image_label

    root.attrs["ome"] = ome_attrs
    root.attrs["nextbrain"] = provenance
    zarr.consolidate_metadata(str(out_path))

    total_bytes = sum(p.stat().st_size for p in out_path.rglob("*") if p.is_file())
    file_count = sum(1 for p in out_path.rglob("*") if p.is_file())
    return {
        "path": str(out_path),
        "bytes": total_bytes,
        "files": file_count,
        "levels": [
            {"level": i, "shape": list(a.shape), "spacing_mm": s}
            for i, (a, s) in enumerate(zip(levels_data, spacings_mm))
        ],
    }


def convert_histology_stain(
    nii_path: Path,
    out_path: Path,
    name: str,
    padded_xyz: tuple[int, int, int],
    ref_affine: np.ndarray,
    subject: str,
    stain: str,
) -> tuple[dict[str, Any], np.ndarray]:
    t0 = time.time()
    img = nib.load(str(nii_path))
    if not np.allclose(img.affine, ref_affine, atol=1e-4):
        raise ValueError(f"{nii_path} affine disagrees with H&E reference affine")
    data = np.asarray(img.dataobj)
    if data.ndim != 4 or data.shape[3] != 3:
        raise ValueError(f"{nii_path} expected 4D RGB shape, got {data.shape}")

    nx, ny, nz, _ = data.shape
    px, py, pz = padded_xyz
    src_min = float(np.nanmin(data))
    src_max = float(np.nanmax(data))
    below_zero = int(np.sum(data < 0))
    above_255 = int(np.sum(data > 255))

    # Build (3, pz, py, px) uint8 padded array directly channel-by-channel to keep peak RAM modest
    l0 = np.zeros((3, pz, py, px), dtype=np.uint8)
    for c in range(3):
        ch = np.nan_to_num(data[..., c], nan=0.0, posinf=255.0, neginf=0.0)
        q = np.clip(np.rint(ch), 0, 255).astype(np.uint8)
        l0[c, :nz, :ny, :nx] = np.transpose(q, (2, 1, 0))
    del data
    gc.collect()

    l1 = downsample_box2_rgb(l0)
    l2 = downsample_box2_rgb(l1)
    l3 = downsample_box2_rgb(l2)

    origin_xyz = ref_affine[:3, 3].astype(np.float64)
    provenance = {
        "dataset": "NextBrain (BUNGEE-TOOLS)",
        "subject": subject,
        "modality": f"histology-{stain}",
        "openneuro_doi": OPENNEURO_DOI,
        "openneuro_commit": OPENNEURO_COMMIT,
        "ucl_doi": UCL_COLLECTION_DOI,
        "paper_doi": PAPER_DOI,
        "source_file": nii_path.name,
        "source_sha256": sha256_file(nii_path),
        "source_shape_xyz": [nx, ny, nz],
        "padded_shape_xyz": [px, py, pz],
        "orientation": "RAS+",
        "source_range": [src_min, src_max],
        "clipped_voxels": {"below_0": below_zero, "above_255": above_255},
    }
    info = write_multiscale_store(
        out_path=out_path,
        name=name,
        levels_data=[l0, l1, l2, l3],
        spacings_mm=[0.2, 0.4, 0.8, 1.6],
        origin_xyz_mm=origin_xyz,
        base_spacing_mm=0.2,
        is_rgb=True,
        provenance=provenance,
    )
    print(
        f"  [{subject} {stain}] {info['bytes']/1e6:.1f} MB in {info['files']} files "
        f"(range [{src_min:.2f}, {src_max:.2f}], {time.time()-t0:.1f}s)",
        flush=True,
    )
    del l0, l1, l2
    gc.collect()
    return info, l3


def convert_pd_mri(
    nii_path: Path,
    out_path: Path,
    name: str,
    padded_xyz: tuple[int, int, int],
    ref_affine: np.ndarray,
    subject: str,
) -> dict[str, Any]:
    t0 = time.time()
    img = nib.load(str(nii_path))
    mri_xyz = np.nan_to_num(np.asarray(img.dataobj, dtype=np.float32), nan=0.0, posinf=0.0, neginf=0.0)
    src_affine = img.affine.astype(np.float64)
    src_shape = list(mri_xyz.shape)
    src_pixdim = [float(x) for x in img.header.get_zooms()[:3]]

    px, py, pz = padded_xyz
    target_shape_xyz = (px // 2, py // 2, pz // 2)
    origin_xyz = ref_affine[:3, 3].astype(np.float64)
    # 0.4 mm grid covering the exact same physical box as the 0.2 mm histology grid
    target_affine = np.eye(4, dtype=np.float64)
    target_affine[0, 0] = 0.4
    target_affine[1, 1] = 0.4
    target_affine[2, 2] = 0.4
    target_affine[:3, 3] = origin_xyz + 0.1

    src_from_target = np.linalg.inv(src_affine) @ target_affine
    resampled_xyz = affine_transform(
        mri_xyz,
        matrix=src_from_target[:3, :3],
        offset=src_from_target[:3, 3],
        output_shape=target_shape_xyz,
        order=1,
        mode="constant",
        cval=0.0,
        prefilter=False,
    )
    del mri_xyz
    np.maximum(resampled_xyz, 0.0, out=resampled_xyz)
    max_val = float(resampled_xyz.max())
    scale = max_val / 65535.0 if max_val > 0 else 1.0
    q_xyz = np.clip(np.rint(resampled_xyz / scale), 0, 65535).astype(np.uint16)
    del resampled_xyz

    l0 = np.ascontiguousarray(np.transpose(q_xyz, (2, 1, 0)))
    del q_xyz
    l1 = downsample_box2_u16(l0)
    l2 = downsample_box2_u16(l1)

    provenance = {
        "dataset": "NextBrain (BUNGEE-TOOLS)",
        "subject": subject,
        "modality": "ex-vivo-PD-MRI",
        "openneuro_doi": OPENNEURO_DOI,
        "openneuro_commit": OPENNEURO_COMMIT,
        "ucl_doi": UCL_COLLECTION_DOI,
        "paper_doi": PAPER_DOI,
        "source_file": nii_path.name,
        "source_sha256": sha256_file(nii_path),
        "source_shape_xyz": src_shape,
        "source_voxel_spacing_mm": src_pixdim,
        "source_affine": np.round(src_affine, 6).tolist(),
        "resampled_to_histology_box": True,
        "interpolation": "trilinear",
        "orientation": "RAS+",
        "intensity_quantization": {"slope": scale, "intercept": 0.0, "max_value": max_val},
    }
    info = write_multiscale_store(
        out_path=out_path,
        name=name,
        levels_data=[l0, l1, l2],
        spacings_mm=[0.4, 0.8, 1.6],
        origin_xyz_mm=origin_xyz,
        base_spacing_mm=0.2,
        is_rgb=False,
        provenance=provenance,
    )
    print(
        f"  [{subject} PD] {info['bytes']/1e6:.1f} MB in {info['files']} files "
        f"(max={max_val:.2f}, scale={scale:.6f}, {time.time()-t0:.1f}s)",
        flush=True,
    )
    del l0, l1, l2
    gc.collect()
    return info


def convert_pd_mri_native(
    nii_path: Path,
    out_path: Path,
    name: str,
    subject: str,
) -> dict[str, Any]:
    """Full-extent RAS+ 0.4 mm OME-Zarr v3 copy of PD MRI preserving every source voxel."""
    t0 = time.time()
    img = nib.load(str(nii_path))
    mri_xyz = np.nan_to_num(np.asarray(img.dataobj, dtype=np.float32), nan=0.0, posinf=0.0, neginf=0.0)
    src_affine = img.affine.astype(np.float64)
    src_shape = mri_xyz.shape
    src_pixdim = [float(x) for x in img.header.get_zooms()[:3]]

    nx, ny, nz = src_shape
    corners_ijk = np.array(
        [[i, j, k, 1.0] for i in (0, nx - 1) for j in (0, ny - 1) for k in (0, nz - 1)],
        dtype=np.float64,
    )
    corners_ras = (src_affine @ corners_ijk.T).T[:, :3]
    spacing = 0.4
    min_ras = np.floor(corners_ras.min(axis=0) / spacing) * spacing
    max_ras = np.ceil(corners_ras.max(axis=0) / spacing) * spacing
    span_vox = np.ceil((max_ras - min_ras) / spacing).astype(int) + 1
    target_shape_xyz = tuple(ceil_multiple(int(d), 4) for d in span_vox)

    target_affine = np.eye(4, dtype=np.float64)
    target_affine[0, 0] = spacing
    target_affine[1, 1] = spacing
    target_affine[2, 2] = spacing
    target_affine[:3, 3] = min_ras

    # Confirm every positive source voxel center lies inside the full-extent bounding box.
    pos_idx = np.argwhere(mri_xyz > 0)
    if len(pos_idx) > 0:
        lo_ras = corners_ras.min(axis=0)
        hi_ras = corners_ras.max(axis=0)
        box_max = min_ras + np.array(target_shape_xyz, dtype=np.float64) * spacing
        if np.any(lo_ras < min_ras - 1e-6) or np.any(hi_ras > box_max + 1e-6):
            raise AssertionError(f"{subject} native PD bounding box failed to enclose source corners")

    src_from_target = np.linalg.inv(src_affine) @ target_affine
    resampled_xyz = affine_transform(
        mri_xyz,
        matrix=src_from_target[:3, :3],
        offset=src_from_target[:3, 3],
        output_shape=target_shape_xyz,
        order=1,
        mode="constant",
        cval=0.0,
        prefilter=False,
    )
    del mri_xyz
    np.maximum(resampled_xyz, 0.0, out=resampled_xyz)
    max_val = float(resampled_xyz.max())
    scale = max_val / 65535.0 if max_val > 0 else 1.0
    q_xyz = np.clip(np.rint(resampled_xyz / scale), 0, 65535).astype(np.uint16)
    del resampled_xyz

    l0 = np.ascontiguousarray(np.transpose(q_xyz, (2, 1, 0)))
    del q_xyz
    l1 = downsample_box2_u16(l0)
    l2 = downsample_box2_u16(l1)

    provenance = {
        "dataset": "NextBrain (BUNGEE-TOOLS)",
        "subject": subject,
        "modality": "ex-vivo-PD-MRI-native",
        "openneuro_doi": OPENNEURO_DOI,
        "openneuro_commit": OPENNEURO_COMMIT,
        "ucl_doi": UCL_COLLECTION_DOI,
        "paper_doi": PAPER_DOI,
        "source_file": nii_path.name,
        "source_sha256": sha256_file(nii_path),
        "source_shape_xyz": list(src_shape),
        "source_voxel_spacing_mm": src_pixdim,
        "source_affine": np.round(src_affine, 6).tolist(),
        "resampled_to_histology_box": False,
        "full_extent_ras": True,
        "interpolation": "trilinear",
        "orientation": "RAS+",
        "intensity_quantization": {"slope": scale, "intercept": 0.0, "max_value": max_val},
    }
    info = write_multiscale_store(
        out_path=out_path,
        name=name,
        levels_data=[l0, l1, l2],
        spacings_mm=[0.4, 0.8, 1.6],
        origin_xyz_mm=min_ras,
        base_spacing_mm=0.4,
        is_rgb=False,
        provenance=provenance,
    )
    print(
        f"  [{subject} PD-native] {info['bytes']/1e6:.1f} MB in {info['files']} files "
        f"(shape={target_shape_xyz}, max={max_val:.2f}, {time.time()-t0:.1f}s)",
        flush=True,
    )
    del l0, l1, l2
    gc.collect()
    return info


def convert_labels(
    nii_path: Path,
    lut_path: Path,
    out_path: Path,
    name: str,
    padded_xyz: tuple[int, int, int],
    ref_affine: np.ndarray,
    subject: str,
) -> dict[str, Any]:
    t0 = time.time()
    img = nib.load(str(nii_path))
    lbl_xyz = np.asarray(img.dataobj, dtype=np.uint16)
    src_affine = img.affine.astype(np.float64)
    src_shape = list(lbl_xyz.shape)

    px, py, pz = padded_xyz
    origin_xyz = ref_affine[:3, 3].astype(np.float64)
    target_affine = ref_affine.astype(np.float64)

    if np.allclose(src_affine, target_affine, atol=1e-4):
        resampled_xyz = np.zeros((px, py, pz), dtype=np.uint16)
        sx, sy, sz = lbl_xyz.shape
        resampled_xyz[: min(sx, px), : min(sy, py), : min(sz, pz)] = lbl_xyz[
            : min(sx, px), : min(sy, py), : min(sz, pz)
        ]
    else:
        src_from_target = np.linalg.inv(src_affine) @ target_affine
        resampled_xyz = affine_transform(
            lbl_xyz,
            matrix=src_from_target[:3, :3],
            offset=src_from_target[:3, 3],
            output_shape=(px, py, pz),
            order=0,
            mode="constant",
            cval=0,
            prefilter=False,
        ).astype(np.uint16)
    del lbl_xyz

    l0 = np.ascontiguousarray(np.transpose(resampled_xyz, (2, 1, 0)))
    del resampled_xyz
    unique_ids = np.unique(l0)
    l1 = downsample_nearest2_u16(l0)
    l2 = downsample_nearest2_u16(l1)
    l3 = downsample_nearest2_u16(l2)

    colors, properties = parse_freesurfer_lut(lut_path)
    lut_ids = {c["label-value"] for c in colors}
    missing_from_lut = [int(v) for v in unique_ids if int(v) not in lut_ids]
    if missing_from_lut:
        print(f"  WARNING [{subject} aparc]: IDs missing from LUT: {missing_from_lut[:10]}", flush=True)

    image_label = {
        "version": "0.5",
        "colors": colors,
        "properties": properties,
        "source": {"image": "../../"},
    }
    provenance = {
        "dataset": "NextBrain (BUNGEE-TOOLS)",
        "subject": subject,
        "modality": "manual-segmentation-aparc",
        "openneuro_doi": OPENNEURO_DOI,
        "openneuro_commit": OPENNEURO_COMMIT,
        "ucl_doi": UCL_COLLECTION_DOI,
        "paper_doi": PAPER_DOI,
        "source_file": nii_path.name,
        "source_sha256": sha256_file(nii_path),
        "source_shape_xyz": src_shape,
        "source_affine": np.round(src_affine, 6).tolist(),
        "resampled_to_histology_box": True,
        "interpolation": "nearest",
        "orientation": "RAS+",
        "unique_label_count": int(len(unique_ids)),
        "max_label_id": int(unique_ids[-1]),
    }
    info = write_multiscale_store(
        out_path=out_path,
        name=name,
        levels_data=[l0, l1, l2, l3],
        spacings_mm=[0.2, 0.4, 0.8, 1.6],
        origin_xyz_mm=origin_xyz,
        base_spacing_mm=0.2,
        is_rgb=False,
        provenance=provenance,
        image_label=image_label,
    )
    print(
        f"  [{subject} aparc] {info['bytes']/1e6:.1f} MB in {info['files']} files "
        f"({len(unique_ids)} unique IDs, max={int(unique_ids[-1])}, {time.time()-t0:.1f}s)",
        flush=True,
    )
    del l0, l1, l2, l3
    gc.collect()
    return info


def write_offline_example(
    l3_rgb: np.ndarray,
    origin_xyz: np.ndarray,
    example_dir: Path,
) -> dict[str, Any]:
    """Write a compact unsharded 2-level (1.6 mm & 3.2 mm) Zarr v3 RGB example."""
    # Pad l3 to even dims so 3.2 mm downsample is exact
    c, z, y, x = l3_rgb.shape
    pz = ceil_multiple(z, 2)
    py = ceil_multiple(y, 2)
    px = ceil_multiple(x, 2)
    if (pz, py, px) != (z, y, x):
        e0 = np.zeros((c, pz, py, px), dtype=np.uint8)
        e0[:, :z, :y, :x] = l3_rgb
    else:
        e0 = l3_rgb
    e1 = downsample_box2_rgb(e0)

    # Origin for 1.6 mm level (factor 8 relative to 0.2 mm)
    origin_16 = origin_xyz + (8.0 - 1.0) * 0.2 * 0.5
    provenance = {
        "dataset": "NextBrain (BUNGEE-TOOLS) — Case 1 H&E overview",
        "subject": "sub-01",
        "modality": "histology-HE-overview",
        "openneuro_doi": OPENNEURO_DOI,
        "openneuro_commit": OPENNEURO_COMMIT,
        "paper_doi": PAPER_DOI,
        "orientation": "RAS+",
    }
    info = write_multiscale_store(
        out_path=example_dir,
        name="NextBrain Case 1 H&E overview",
        levels_data=[e0, e1],
        spacings_mm=[1.6, 3.2],
        origin_xyz_mm=origin_16,
        base_spacing_mm=1.6,
        is_rgb=True,
        provenance=provenance,
        use_sharding=False,
    )
    print(
        f"  [offline example] {info['bytes']/1e6:.2f} MB in {info['files']} files at {example_dir}",
        flush=True,
    )
    return info


def existing_store_info(out_path: Path) -> dict[str, Any] | None:
    zarr_json = out_path / "zarr.json"
    if not zarr_json.exists():
        return None
    meta = json.loads(zarr_json.read_text(encoding="utf-8"))
    consolidated = meta.get("consolidated_metadata", {}).get("metadata", {})
    ms = meta.get("attributes", {}).get("ome", {}).get("multiscales", [{}])[0]
    datasets = ms.get("datasets", [])
    if not datasets:
        return None
    levels = []
    for idx, ds in enumerate(datasets):
        arr_meta = consolidated.get(ds["path"])
        if not arr_meta:
            return None
        scales = [t["scale"] for t in ds.get("coordinateTransformations", []) if t.get("type") == "scale"]
        sp = float(scales[0][-1]) if scales else 0.2
        levels.append({"level": idx, "shape": arr_meta["shape"], "spacing_mm": sp})
    total_bytes = sum(p.stat().st_size for p in out_path.rglob("*") if p.is_file())
    file_count = sum(1 for p in out_path.rglob("*") if p.is_file())
    return {"path": str(out_path), "bytes": total_bytes, "files": file_count, "levels": levels}


def convert_subject(
    subject: str,
    input_dir: Path,
    output_dir: Path,
    example_dir: Path | None = None,
    skip_existing: bool = False,
) -> dict[str, Any]:
    sub_in = input_dir / subject
    sub_out = output_dir / subject
    sub_out.mkdir(parents=True, exist_ok=True)

    he_path = sub_in / "HEc.nii.gz"
    lfb_path = sub_in / "LFBc.nii.gz"
    pd_path = sub_in / f"{subject}_ses-01_PD.nii.gz"
    lbl_path = sub_in / "LABELS.aparc.nii.gz"
    lut_path = sub_in / f"{subject}_lut.txt"

    he_img = nib.load(str(he_path))
    ref_affine = he_img.affine.astype(np.float64)
    linear = ref_affine[:3, :3]
    diag = np.diag(linear)
    off_diag = linear - np.diag(diag)
    if not np.allclose(off_diag, 0.0, atol=1e-4) or not np.allclose(diag, 0.2, atol=1e-3):
        raise ValueError(f"{he_path} expected diagonal +0.2 mm RAS+ affine, got {ref_affine.tolist()}")
    nx, ny, nz = he_img.shape[:3]
    padded_xyz = (
        ceil_multiple(nx, PAD_MULTIPLE),
        ceil_multiple(ny, PAD_MULTIPLE),
        ceil_multiple(nz, PAD_MULTIPLE),
    )
    box_mm = [round(d * 0.2, 4) for d in padded_xyz]
    print(
        f"=== Converting {subject}: src_xyz=({nx},{ny},{nz}) -> padded_xyz={padded_xyz}, box_mm={box_mm} ===",
        flush=True,
    )

    he_out = sub_out / f"{subject}_stain-HE.ome.zarr"
    he_info = existing_store_info(he_out) if skip_existing else None
    he_l3 = None
    if he_info is not None:
        print(f"  [{subject} HE] reusing existing ({he_info['bytes']/1e6:.1f} MB)", flush=True)
    else:
        he_info, he_l3 = convert_histology_stain(
            he_path,
            he_out,
            f"{SUBJECT_LABELS[subject]} H&E",
            padded_xyz,
            ref_affine,
            subject,
            "HE",
        )

    example_info = None
    if subject == "sub-01" and example_dir is not None:
        if he_l3 is None and not (skip_existing and existing_store_info(example_dir) is not None):
            he_l3 = np.asarray(zarr.open_array(str(he_out / "3"), mode="r")[:], dtype=np.uint8)
        if he_l3 is not None:
            example_info = write_offline_example(he_l3, ref_affine[:3, 3], example_dir)
    del he_l3

    lfb_out = sub_out / f"{subject}_stain-LFB.ome.zarr"
    lfb_info = existing_store_info(lfb_out) if skip_existing else None
    if lfb_info is not None:
        print(f"  [{subject} LFB] reusing existing ({lfb_info['bytes']/1e6:.1f} MB)", flush=True)
    else:
        lfb_info, _ = convert_histology_stain(
            lfb_path,
            lfb_out,
            f"{SUBJECT_LABELS[subject]} LFB",
            padded_xyz,
            ref_affine,
            subject,
            "LFB",
        )

    pd_out = sub_out / f"{subject}_PD.ome.zarr"
    pd_info = existing_store_info(pd_out) if skip_existing else None
    if pd_info is not None:
        print(f"  [{subject} PD] reusing existing ({pd_info['bytes']/1e6:.1f} MB)", flush=True)
    else:
        pd_info = convert_pd_mri(
            pd_path,
            pd_out,
            f"{SUBJECT_LABELS[subject]} PD MRI",
            padded_xyz,
            ref_affine,
            subject,
        )

    pd_native_out = sub_out / f"{subject}_PD-native.ome.zarr"
    pd_native_info = existing_store_info(pd_native_out) if skip_existing else None
    if pd_native_info is not None:
        print(f"  [{subject} PD-native] reusing existing ({pd_native_info['bytes']/1e6:.1f} MB)", flush=True)
    else:
        pd_native_info = convert_pd_mri_native(
            pd_path,
            pd_native_out,
            f"{SUBJECT_LABELS[subject]} PD MRI (native full extent)",
            subject,
        )

    # Register anatomical labels inside the H&E image's NGFF 0.5 `labels` group.
    labels_dir = he_out / "labels"
    labels_dir.mkdir(parents=True, exist_ok=True)
    (labels_dir / "zarr.json").write_text(
        json.dumps(
            {
                "zarr_format": 3,
                "node_type": "group",
                "attributes": {"ome": {"version": "0.5", "labels": ["aparc"]}},
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    lbl_out = labels_dir / "aparc"
    lbl_info = existing_store_info(lbl_out) if skip_existing else None
    if lbl_info is not None:
        print(f"  [{subject} aparc] reusing existing ({lbl_info['bytes']/1e6:.1f} MB)", flush=True)
    else:
        lbl_info = convert_labels(
            lbl_path,
            lut_path,
            lbl_out,
            f"{SUBJECT_LABELS[subject]} Labels",
            padded_xyz,
            ref_affine,
            subject,
        )
    # Remove any legacy sibling label store from earlier conversions.
    legacy_lbl_out = sub_out / f"{subject}_seg-aparc.ome.zarr"
    if legacy_lbl_out.exists():
        shutil.rmtree(legacy_lbl_out)
    # Re-consolidate H&E root metadata so standard NGFF readers discover labels/aparc.
    zarr.consolidate_metadata(str(he_out))
    # Preserve standalone consolidated metadata on labels/aparc as well.
    zarr.consolidate_metadata(str(lbl_out))
    shutil.copy2(lut_path, sub_out / f"{subject}_lut.txt")

    # Verify box equality across all 4 aligned modalities
    for mod, info in [("HE", he_info), ("LFB", lfb_info), ("PD", pd_info), ("aparc", lbl_info)]:
        l0 = info["levels"][0]
        sp = l0["spacing_mm"]
        spatial = l0["shape"][-3:]  # z, y, x
        mod_box_xyz = [round(spatial[2] * sp, 4), round(spatial[1] * sp, 4), round(spatial[0] * sp, 4)]
        if mod_box_xyz != box_mm:
            raise AssertionError(f"{subject} {mod} box {mod_box_xyz} != {box_mm}")

    return {
        "id": subject,
        "label": SUBJECT_LABELS[subject],
        "box_mm_xyz": box_mm,
        "origin_mm_xyz": [round(float(v), 4) for v in ref_affine[:3, 3]],
        "layers": [
            {
                "id": "HE",
                "name": f"{SUBJECT_LABELS[subject]} — H&E histology",
                "path": f"{subject}/{subject}_stain-HE.ome.zarr",
                "colorModel": "rgb",
                "bytes": he_info["bytes"],
                "files": he_info["files"],
            },
            {
                "id": "LFB",
                "name": f"{SUBJECT_LABELS[subject]} — LFB histology",
                "path": f"{subject}/{subject}_stain-LFB.ome.zarr",
                "colorModel": "rgb",
                "bytes": lfb_info["bytes"],
                "files": lfb_info["files"],
            },
            {
                "id": "PD",
                "name": f"{SUBJECT_LABELS[subject]} — Ex vivo PD MRI",
                "path": f"{subject}/{subject}_PD.ome.zarr",
                "colorModel": "gray",
                "bytes": pd_info["bytes"],
                "files": pd_info["files"],
            },
            {
                "id": "aparc",
                "name": f"{SUBJECT_LABELS[subject]} — Anatomical labels",
                "path": f"{subject}/{subject}_stain-HE.ome.zarr/labels/aparc",
                "colorModel": "label",
                "bytes": lbl_info["bytes"],
                "files": lbl_info["files"],
            },
        ],
        "pdNative": {
            "path": f"{subject}/{subject}_PD-native.ome.zarr",
            "bytes": pd_native_info["bytes"],
            "files": pd_native_info["files"],
        },
        "lut": f"{subject}/{subject}_lut.txt",
        "example": example_info,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--example-dir", type=Path, default=None)
    parser.add_argument(
        "--subjects",
        nargs="+",
        default=["sub-01", "sub-02", "sub-03", "sub-04", "sub-05"],
    )
    parser.add_argument("--skip-existing", action="store_true")
    args = parser.parse_args()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    catalog_path = args.output_dir / "catalog.json"
    existing: dict[str, Any] = {}
    if catalog_path.exists():
        for entry in json.loads(catalog_path.read_text(encoding="utf-8")).get("subjects", []):
            existing[entry["id"]] = entry

    for subject in args.subjects:
        result = convert_subject(
            subject,
            args.input_dir,
            args.output_dir,
            args.example_dir,
            skip_existing=args.skip_existing,
        )
        result.pop("example", None)
        existing[subject] = result
        catalog = {
            "schemaVersion": 1,
            "dataset": "NextBrain (BUNGEE-TOOLS) OME-Zarr v3",
            "license": "CC0-1.0",
            "source": {
                "openneuro": OPENNEURO_DOI,
                "openneuro_commit": OPENNEURO_COMMIT,
                "ucl_repository": UCL_COLLECTION_DOI,
                "paper": PAPER_DOI,
            },
            "subjects": [existing[k] for k in sorted(existing)],
        }
        catalog_path.write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf-8")

    print(f"Done. Catalog written to {catalog_path}", flush=True)


if __name__ == "__main__":
    main()
