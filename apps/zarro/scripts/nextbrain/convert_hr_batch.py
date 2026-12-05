#!/usr/bin/env python3
"""Batch-convert high-resolution (~7.94 um in-plane) UCL NextBrain tissue blocks to OME-Zarr v3.

Clones (or reuses --repo-dir) a pinned UCL/NextBrain-Case-* commit, converts all
(or selected) histology_hr blocks in parallel across CPU cores using multi-slice
sharding (shard_z up to 8 at L0, full z at coarse levels, 1-slice 256x256 inner
tiles), computes per-block physical spacing from matrix.txt, and extracts top
anatomical structures from slices_labels_npz + FreeSurfer LUT.
"""

from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, as_completed
import csv
import gc
import json
import os
import shutil
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
import zarr
from zarr.codecs import GzipCodec

Image.MAX_IMAGE_PIXELS = None

OPENNEURO_DOI = "10.18112/openneuro.ds007677.v1.0.0"
UCL_COLLECTION_DOI = "10.5522/04/24243835.v1"
PAPER_DOI = "10.1038/s41586-025-09708-2"

CASE_CONFIG = {
    "sub-01": {
        "case_id": "P57-16",
        "label": "Case 1 (sub-01)",
        "repo": "UCL/NextBrain-Case-1",
        "commit": "21b097d599fbeae883119c768ff7897dd438d4d2",
    },
    "sub-02": {
        "case_id": "P41-16",
        "label": "Case 2 (sub-02)",
        "repo": "UCL/NextBrain-Case-2",
        "commit": "9c29e15e2eef6db902296f53de636d57fc5aa6a1",
    },
    "sub-03": {
        "case_id": "P58-16",
        "label": "Case 3 (sub-03)",
        "repo": "UCL/NextBrain-Case-3",
        "commit": "a74f3a7a679df49a2cc62a15268724b4492ad9cd",
    },
    "sub-04": {
        "case_id": "P85-18",
        "label": "Case 4 (sub-04)",
        "repo": "UCL/NextBrain-Case-4",
        "commit": "7cac312e766d603e82928845538f2a2996ec38cb",
    },
    "sub-05": {
        "case_id": "EX9-19",
        "label": "Case 5 (sub-05)",
        "repo": "UCL/NextBrain-Case-5",
        "commit": "91c191c3deddca9ef5393349dc1d55f058599b0e",
    },
}

REGION_NAMES = {
    "A": "Anterior cerebrum",
    "P": "Posterior cerebrum",
    "C": "Cerebellum",
    "B": "Brainstem",
}

DEFAULT_IN_PLANE_MM = 0.0079375
DEFAULT_SLICE_SPACING_MM = 0.5
PAD_MULTIPLE = 64
NUM_LEVELS = 7
TILE_EDGE = 256
SHARD_EDGE = 2048
GZIP_LEVEL = 1

# Generic background/WM labels deprioritized when summarizing salient block anatomy
GENERIC_LABEL_SUBSTRINGS = (
    "unknown",
    "background",
    "white-matter",
    "white_matter",
    "white matter",
    "cerebral-white-matter",
    "cerebellum-white-matter",
    "wm",
    "ventricle",
    "csf",
    "vessel",
    "choroid",
)


def ceil_multiple(n: int, m: int) -> int:
    return ((n + m - 1) // m) * m


def parse_freesurfer_lut(lut_path: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[int, str]]:
    colors: list[dict[str, Any]] = []
    properties: list[dict[str, Any]] = []
    id_to_name: dict[int, str] = {}
    for raw in lut_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 5 or not parts[0].isdigit():
            continue
        label_id = int(parts[0])
        name = parts[1]
        r, g, b = int(parts[2]), int(parts[3]), int(parts[4])
        alpha = 0 if label_id == 0 else 255
        colors.append({"label-value": label_id, "rgba": [r, g, b, alpha]})
        properties.append({"label-value": label_id, "name": name})
        id_to_name[label_id] = name
    return colors, properties, id_to_name


def parse_block_spacing(matrix_path: Path) -> tuple[float, float]:
    if not matrix_path.exists():
        return DEFAULT_IN_PLANE_MM, DEFAULT_SLICE_SPACING_MM
    M = np.loadtxt(str(matrix_path))
    if M.shape != (4, 4):
        return DEFAULT_IN_PLANE_MM, DEFAULT_SLICE_SPACING_MM
    col_norms = np.linalg.norm(M[:3, :3], axis=0)
    # matrix.txt maps pixel/slice coords -> 0.4 mm isotropic MRI voxel space
    xy_mm = float(np.sqrt(col_norms[0] * col_norms[1]) * 0.4)
    z_mm = float(col_norms[2] * 0.4)
    if not (0.002 <= xy_mm <= 0.05):
        xy_mm = DEFAULT_IN_PLANE_MM
    if not (0.05 <= z_mm <= 2.5):
        z_mm = DEFAULT_SLICE_SPACING_MM
    return round(xy_mm, 7), round(z_mm, 5)


def downsample2d_box_rgb_slab(slab_czyx: np.ndarray) -> np.ndarray:
    out = slab_czyx[:, :, 0::2, 0::2].astype(np.uint16)
    out += slab_czyx[:, :, 0::2, 1::2]
    out += slab_czyx[:, :, 1::2, 0::2]
    out += slab_czyx[:, :, 1::2, 1::2]
    out += 2
    out >>= 2
    return out.astype(np.uint8)


def downsample2d_box_gray_slab(slab_zyx: np.ndarray) -> np.ndarray:
    out = slab_zyx[:, 0::2, 0::2].astype(np.uint16)
    out += slab_zyx[:, 0::2, 1::2]
    out += slab_zyx[:, 1::2, 0::2]
    out += slab_zyx[:, 1::2, 1::2]
    out += 2
    out >>= 2
    return out.astype(np.uint8)


def downsample2d_nearest_u16_slab(slab_zyx: np.ndarray) -> np.ndarray:
    return np.ascontiguousarray(slab_zyx[:, ::2, ::2])


def shard_z_for_level(lv: int, n_slices: int, h: int, w: int) -> int | None:
    """Choose multi-slice shard depth so file count stays low while shards stay ~10-40 MB."""
    if lv == NUM_LEVELS - 1:
        return None  # single unsharded overview chunk
    if h <= TILE_EDGE * 2 and w <= TILE_EDGE * 2:
        # Put all slices of small coarse levels into a single shard (1-slice inner tiles)
        return n_slices if n_slices > 1 else None
    if lv == 0:
        return min(4, n_slices)
    if lv == 1:
        return min(8, n_slices)
    return n_slices


def create_anisotropic_store(
    out_path: Path,
    name: str,
    n_slices: int,
    base_h: int,
    base_w: int,
    in_plane_mm: float,
    slice_spacing_mm: float,
    dtype: str,
    is_rgb: bool,
    provenance: dict[str, Any],
    image_label: dict[str, Any] | None = None,
    num_levels: int = NUM_LEVELS,
) -> tuple[zarr.Group, list[zarr.Array], list[int]]:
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
    arrays: list[zarr.Array] = []
    shard_zs: list[int] = []

    for lv in range(num_levels):
        factor = 1 << lv
        h = base_h // factor
        w = base_w // factor
        sp_xy = in_plane_mm * factor
        shift_xy = 0.0 if image_label is not None else (factor - 1.0) * in_plane_mm * 0.5
        if is_rgb:
            shape = (3, n_slices, h, w)
            scale = [1.0, slice_spacing_mm, sp_xy, sp_xy]
            translation = [0.0, 0.0, shift_xy, shift_xy]
        else:
            shape = (n_slices, h, w)
            scale = [slice_spacing_mm, sp_xy, sp_xy]
            translation = [0.0, shift_xy, shift_xy]

        datasets.append(
            {
                "path": str(lv),
                "coordinateTransformations": [
                    {"type": "scale", "scale": scale},
                    {"type": "translation", "translation": translation},
                ],
            }
        )

        sz = shard_z_for_level(lv, n_slices, h, w)
        if lv == num_levels - 1:
            chunks = shape
            shards = None
            shard_zs.append(n_slices)
        elif sz is None:
            c_spatial = (1, min(TILE_EDGE, h), min(TILE_EDGE, w))
            chunks = (3, *c_spatial) if is_rgb else c_spatial
            shards = None
            shard_zs.append(1)
        else:
            c_spatial = (1, min(TILE_EDGE, h), min(TILE_EDGE, w))
            s_spatial = (
                sz,
                min(SHARD_EDGE, ceil_multiple(h, c_spatial[1])),
                min(SHARD_EDGE, ceil_multiple(w, c_spatial[2])),
            )
            chunks = (3, *c_spatial) if is_rgb else c_spatial
            shards = (3, *s_spatial) if is_rgb else s_spatial
            shard_zs.append(sz)

        kwargs: dict[str, Any] = {
            "shape": shape,
            "chunks": chunks,
            "dtype": dtype,
            "fill_value": 0,
            "compressors": GzipCodec(level=GZIP_LEVEL),
            "dimension_names": dim_names,
        }
        if shards is not None:
            kwargs["shards"] = shards
        arrays.append(root.create_array(str(lv), **kwargs))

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
                {"label": "R", "color": "FF0000", "active": True, "window": {"start": 0, "end": 255, "min": 0, "max": 255}},
                {"label": "G", "color": "00FF00", "active": True, "window": {"start": 0, "end": 255, "min": 0, "max": 255}},
                {"label": "B", "color": "0000FF", "active": True, "window": {"start": 0, "end": 255, "min": 0, "max": 255}},
            ],
            "rdefs": {"model": "color"},
        }
    if image_label is not None:
        ome_attrs["image-label"] = image_label

    root.attrs["ome"] = ome_attrs
    root.attrs["nextbrain"] = provenance
    return root, arrays, shard_zs


def store_stats(out_path: Path) -> tuple[int, int]:
    files = [p for p in out_path.rglob("*") if p.is_file()]
    return sum(p.stat().st_size for p in files), len(files)


def clean_structure_name(name: str) -> str:
    for prefix in ("Left-", "Right-", "ctx-lh-", "ctx-rh-", "lh-", "rh-"):
        if name.startswith(prefix):
            name = name[len(prefix):]
    return name.replace("-", " ").replace("_", " ")


def summarize_anatomy(label_counts: Counter[int], id_to_name: dict[int, str], block_name: str) -> list[str]:
    salient: list[tuple[int, str]] = []
    fallback: list[tuple[int, str]] = []
    seen: set[str] = set()
    for lid, cnt in label_counts.most_common(40):
        if lid == 0:
            continue
        raw = id_to_name.get(lid, "")
        if not raw:
            continue
        low = raw.lower()
        nice = clean_structure_name(raw)
        if nice.lower() in seen:
            continue
        seen.add(nice.lower())
        if any(sub in low for sub in GENERIC_LABEL_SUBSTRINGS):
            fallback.append((cnt, nice))
        else:
            salient.append((cnt, nice))
    top = [name for _, name in salient[:3]]
    if len(top) < 2:
        top.extend(name for _, name in fallback[: 2 - len(top)])
    return top


def discover_slice_indices(block_dir: Path) -> int:
    max_idx = -1
    for sub, ext in (
        ("slices_HE", ".webp"),
        ("slices_LFB", ".webp"),
        ("slices_MRI", ".webp"),
        ("slices_labels_npz", ".npz"),
    ):
        d = block_dir / sub
        if not d.exists():
            continue
        for p in d.iterdir():
            if p.name.startswith("slice_") and p.name.endswith(ext):
                stem = p.name[len("slice_") : -len(ext)]
                if stem.isdigit():
                    max_idx = max(max_idx, int(stem))
    return max_idx + 1


def _write_rgb_modality(
    raw_sub_dir: Path,
    out_path: Path,
    title: str,
    modality: str,
    n_slices: int,
    x0: int,
    y0: int,
    crop_h: int,
    crop_w: int,
    in_plane_mm: float,
    slice_spacing_mm: float,
    common_prov: dict[str, Any],
) -> tuple[int, int]:
    _, arrays, shard_zs = create_anisotropic_store(
        out_path=out_path,
        name=title,
        n_slices=n_slices,
        base_h=crop_h,
        base_w=crop_w,
        in_plane_mm=in_plane_mm,
        slice_spacing_mm=slice_spacing_mm,
        dtype="uint8",
        is_rgb=True,
        provenance={**common_prov, "modality": modality},
    )
    slab_step = shard_zs[0]
    # Buffer coarse levels (lv >= 2) in RAM to write each full-z shard once!
    coarse_bufs = {
        lv: np.zeros((3, n_slices, crop_h >> lv, crop_w >> lv), dtype=np.uint8)
        for lv in range(2, NUM_LEVELS)
    }
    l1_step = shard_zs[1]
    l1_buf = np.zeros((3, l1_step, crop_h >> 1, crop_w >> 1), dtype=np.uint8)
    l1_start = 0

    for z0 in range(0, n_slices, slab_step):
        z1 = min(n_slices, z0 + slab_step)
        dz = z1 - z0
        slab = np.zeros((3, dz, crop_h, crop_w), dtype=np.uint8)
        for zi, z in enumerate(range(z0, z1)):
            p = raw_sub_dir / f"slice_{z:02d}.webp"
            if not p.exists():
                continue
            im = Image.open(p).convert("RGB")
            im_w, im_h = im.size
            cx1 = min(x0 + crop_w, im_w)
            cy1 = min(y0 + crop_h, im_h)
            if cx1 > x0 and cy1 > y0:
                cropped = np.asarray(im.crop((x0, y0, cx1, cy1)), dtype=np.uint8)
                canvas = np.zeros((crop_h, crop_w, 3), dtype=np.uint8)
                canvas[: cropped.shape[0], : cropped.shape[1], :] = cropped
                slab[:, zi, :, :] = np.transpose(canvas[::-1, :, :], (2, 0, 1))
        arrays[0][:, z0:z1, :, :] = slab
        cur = downsample2d_box_rgb_slab(slab)
        del slab

        # Accumulate into L1 shard buffer and flush when full or at end
        off = z0 - l1_start
        l1_buf[:, off : off + dz, :, :] = cur
        if z1 - l1_start >= l1_step or z1 == n_slices:
            end_z = z1
            arrays[1][:, l1_start:end_z, :, :] = l1_buf[:, : end_z - l1_start, :, :]
            l1_start = end_z

        for lv in range(2, NUM_LEVELS):
            cur = downsample2d_box_rgb_slab(cur)
            coarse_bufs[lv][:, z0:z1, :, :] = cur
        del cur

    for lv in range(2, NUM_LEVELS):
        arrays[lv][:] = coarse_bufs[lv]
    del coarse_bufs, l1_buf
    zarr.consolidate_metadata(str(out_path))
    return store_stats(out_path)


def _write_gray_modality(
    raw_sub_dir: Path,
    out_path: Path,
    title: str,
    modality: str,
    n_slices: int,
    x0: int,
    y0: int,
    crop_h: int,
    crop_w: int,
    in_plane_mm: float,
    slice_spacing_mm: float,
    common_prov: dict[str, Any],
) -> tuple[int, int]:
    _, arrays, shard_zs = create_anisotropic_store(
        out_path=out_path,
        name=title,
        n_slices=n_slices,
        base_h=crop_h,
        base_w=crop_w,
        in_plane_mm=in_plane_mm,
        slice_spacing_mm=slice_spacing_mm,
        dtype="uint8",
        is_rgb=False,
        provenance={**common_prov, "modality": modality},
    )
    slab_step = shard_zs[0]
    coarse_bufs = {
        lv: np.zeros((n_slices, crop_h >> lv, crop_w >> lv), dtype=np.uint8)
        for lv in range(2, NUM_LEVELS)
    }
    l1_step = shard_zs[1]
    l1_buf = np.zeros((l1_step, crop_h >> 1, crop_w >> 1), dtype=np.uint8)
    l1_start = 0

    for z0 in range(0, n_slices, slab_step):
        z1 = min(n_slices, z0 + slab_step)
        dz = z1 - z0
        slab = np.zeros((dz, crop_h, crop_w), dtype=np.uint8)
        for zi, z in enumerate(range(z0, z1)):
            p = raw_sub_dir / f"slice_{z:02d}.webp"
            if not p.exists():
                continue
            im = Image.open(p).convert("L")
            im_w, im_h = im.size
            cx1 = min(x0 + crop_w, im_w)
            cy1 = min(y0 + crop_h, im_h)
            if cx1 > x0 and cy1 > y0:
                cropped = np.asarray(im.crop((x0, y0, cx1, cy1)), dtype=np.uint8)
                canvas = np.zeros((crop_h, crop_w), dtype=np.uint8)
                canvas[: cropped.shape[0], : cropped.shape[1]] = cropped
                slab[zi, :, :] = canvas[::-1, :]
        arrays[0][z0:z1, :, :] = slab
        cur = downsample2d_box_gray_slab(slab)
        del slab

        off = z0 - l1_start
        l1_buf[off : off + dz, :, :] = cur
        if z1 - l1_start >= l1_step or z1 == n_slices:
            end_z = z1
            arrays[1][l1_start:end_z, :, :] = l1_buf[: end_z - l1_start, :, :]
            l1_start = end_z

        for lv in range(2, NUM_LEVELS):
            cur = downsample2d_box_gray_slab(cur)
            coarse_bufs[lv][z0:z1, :, :] = cur
        del cur

    for lv in range(2, NUM_LEVELS):
        arrays[lv][:] = coarse_bufs[lv]
    del coarse_bufs, l1_buf
    zarr.consolidate_metadata(str(out_path))
    return store_stats(out_path)


def _convert_one_block(job: dict[str, Any]) -> dict[str, Any]:
    t0 = time.time()
    sub_id = job["sub_id"]
    case_id = job["case_id"]
    case_label = job["case_label"]
    repo = job["repo"]
    commit = job["commit"]
    blk_str = job["blk_str"]
    block_name = job["block_name"]
    block_dir = Path(job["block_dir"])
    lut_path = Path(job["lut_path"])
    out_root = Path(job["out_root"])

    n_slices = discover_slice_indices(block_dir)
    if n_slices <= 0:
        raise ValueError(f"No slices found in {block_dir}")

    # Tight tissue bounding box across HE slices (falling back to LFB if HE missing)
    y0, y1, x0, x1 = 10**9, 0, 10**9, 0
    im_max_w, im_max_h = 0, 0
    for z in range(n_slices):
        p = block_dir / "slices_HE" / f"slice_{z:02d}.webp"
        if not p.exists():
            p = block_dir / "slices_LFB" / f"slice_{z:02d}.webp"
        if not p.exists():
            continue
        im = Image.open(p)
        im_max_w = max(im_max_w, im.size[0])
        im_max_h = max(im_max_h, im.size[1])
        bbox = im.getbbox()
        if bbox:
            bx0, by0, bx1, by1 = bbox
            x0, y0 = min(x0, bx0), min(y0, by0)
            x1, y1 = max(x1, bx1), max(y1, by1)
    if x1 <= x0 or y1 <= y0:
        raise ValueError(f"Empty bbox in {block_dir}")
    # Small safety margin in case LFB extends a few pixels past HE
    x0 = max(0, x0 - 32)
    y0 = max(0, y0 - 32)
    x1 = min(im_max_w, x1 + 32)
    y1 = min(im_max_h, y1 + 32)

    crop_w = ceil_multiple(x1 - x0, PAD_MULTIPLE)
    crop_h = ceil_multiple(y1 - y0, PAD_MULTIPLE)
    in_plane_mm, slice_spacing_mm = parse_block_spacing(block_dir / "matrix.txt")

    block_id = f"{sub_id}-block-{blk_str}"
    block_out_dir = out_root / "blocks" / sub_id / block_id
    block_out_dir.mkdir(parents=True, exist_ok=True)
    region = REGION_NAMES.get(block_name[:1], "Cerebrum")
    base_title = f"{case_label} — Block {blk_str} ({block_name}, ~8 µm)"

    common_prov = {
        "dataset": "NextBrain (BUNGEE-TOOLS) — High-resolution tissue block",
        "subject": sub_id,
        "case_id": case_id,
        "block_num": blk_str,
        "block_name": block_name,
        "region": region,
        "source_repo": repo,
        "source_commit": commit,
        "openneuro_doi": OPENNEURO_DOI,
        "ucl_doi": UCL_COLLECTION_DOI,
        "paper_doi": PAPER_DOI,
        "in_plane_um": round(in_plane_mm * 1000.0, 4),
        "slice_spacing_um": round(slice_spacing_mm * 1000.0, 2),
        "crop_bbox_xy": [x0, y0, x0 + crop_w, y0 + crop_h],
        "y_flipped_for_display_up": True,
    }

    he_out = block_out_dir / f"{block_id}_stain-HE.ome.zarr"
    lfb_out = block_out_dir / f"{block_id}_stain-LFB.ome.zarr"
    mri_out = block_out_dir / f"{block_id}_MRI.ome.zarr"

    he_bytes, he_files = _write_rgb_modality(
        block_dir / "slices_HE",
        he_out,
        f"{base_title} — H&E",
        "histology-hr-HE",
        n_slices,
        x0,
        y0,
        crop_h,
        crop_w,
        in_plane_mm,
        slice_spacing_mm,
        common_prov,
    )
    gc.collect()

    lfb_bytes, lfb_files = _write_rgb_modality(
        block_dir / "slices_LFB",
        lfb_out,
        f"{base_title} — LFB",
        "histology-hr-LFB",
        n_slices,
        x0,
        y0,
        crop_h,
        crop_w,
        in_plane_mm,
        slice_spacing_mm,
        common_prov,
    )
    gc.collect()

    mri_bytes, mri_files = _write_gray_modality(
        block_dir / "slices_MRI",
        mri_out,
        f"{base_title} — Ex vivo MRI",
        "ex-vivo-MRI-hr-section",
        n_slices,
        x0,
        y0,
        crop_h,
        crop_w,
        in_plane_mm,
        slice_spacing_mm,
        common_prov,
    )
    gc.collect()

    # NGFF 0.5 registered anatomical labels inside HE/labels/aparc
    colors, properties, id_to_name = parse_freesurfer_lut(lut_path)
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
    _, lbl_arrays, lbl_shard_zs = create_anisotropic_store(
        out_path=lbl_out,
        name=f"{base_title} — Anatomical labels",
        n_slices=n_slices,
        base_h=crop_h,
        base_w=crop_w,
        in_plane_mm=in_plane_mm,
        slice_spacing_mm=slice_spacing_mm,
        dtype="uint16",
        is_rgb=False,
        provenance={**common_prov, "modality": "manual-segmentation-hr-aparc"},
        image_label={
            "version": "0.5",
            "colors": colors,
            "properties": properties,
            "source": {"image": "../../"},
        },
    )
    slab_step = lbl_shard_zs[0]
    coarse_bufs = {
        lv: np.zeros((n_slices, crop_h >> lv, crop_w >> lv), dtype=np.uint16)
        for lv in range(2, NUM_LEVELS)
    }
    l1_step = lbl_shard_zs[1]
    l1_buf = np.zeros((l1_step, crop_h >> 1, crop_w >> 1), dtype=np.uint16)
    l1_start = 0
    label_counts: Counter[int] = Counter()

    for z0 in range(0, n_slices, slab_step):
        z1 = min(n_slices, z0 + slab_step)
        dz = z1 - z0
        slab = np.zeros((dz, crop_h, crop_w), dtype=np.uint16)
        for zi, z in enumerate(range(z0, z1)):
            npz_path = block_dir / "slices_labels_npz" / f"slice_{z:02d}.npz"
            if not npz_path.exists():
                continue
            raw_lbl = np.load(npz_path)["data"].astype(np.uint16, copy=False)
            rh, rw = raw_lbl.shape
            cy1 = min(y0 + crop_h, rh)
            cx1 = min(x0 + crop_w, rw)
            if cy1 > y0 and cx1 > x0:
                sub = raw_lbl[y0:cy1, x0:cx1]
                canvas = np.zeros((crop_h, crop_w), dtype=np.uint16)
                canvas[: sub.shape[0], : sub.shape[1]] = sub
                slab[zi, :, :] = canvas[::-1, :]
        lbl_arrays[0][z0:z1, :, :] = slab
        cur = downsample2d_nearest_u16_slab(slab)
        del slab

        off = z0 - l1_start
        l1_buf[off : off + dz, :, :] = cur
        if z1 - l1_start >= l1_step or z1 == n_slices:
            end_z = z1
            lbl_arrays[1][l1_start:end_z, :, :] = l1_buf[: end_z - l1_start, :, :]
            l1_start = end_z

        for lv in range(2, NUM_LEVELS):
            cur = downsample2d_nearest_u16_slab(cur)
            coarse_bufs[lv][z0:z1, :, :] = cur
        # Count anatomical labels on the L6 coarse slab (fast & proportional)
        vals, cnts = np.unique(cur, return_counts=True)
        for v, c in zip(vals.tolist(), cnts.tolist()):
            if v > 0:
                label_counts[v] += c
        del cur

    for lv in range(2, NUM_LEVELS):
        lbl_arrays[lv][:] = coarse_bufs[lv]
    del coarse_bufs, l1_buf
    zarr.consolidate_metadata(str(he_out))
    zarr.consolidate_metadata(str(lbl_out))
    lbl_bytes, lbl_files = store_stats(lbl_out)
    # he_out includes labels/aparc now, recompute total block size cleanly
    tot_bytes, tot_files = store_stats(block_out_dir)
    top_structures = summarize_anatomy(label_counts, id_to_name, block_name)
    gc.collect()

    # Return structured block metadata and save a per-block completion marker for safe resume
    meta = {
        "id": block_id,
        "subject": sub_id,
        "case_id": case_id,
        "block_num": blk_str,
        "block_name": block_name,
        "region": region,
        "top_structures": top_structures,
        "n_slices": n_slices,
        "shape_l0_zyx": [n_slices, crop_h, crop_w],
        "in_plane_um": round(in_plane_mm * 1000.0, 2),
        "slice_spacing_um": round(slice_spacing_mm * 1000.0, 1),
        "bytes": tot_bytes,
        "files": tot_files,
        "elapsed_s": round(time.time() - t0, 1),
        "paths": {
            "HE": f"blocks/{sub_id}/{block_id}/{block_id}_stain-HE.ome.zarr",
            "LFB": f"blocks/{sub_id}/{block_id}/{block_id}_stain-LFB.ome.zarr",
            "MRI": f"blocks/{sub_id}/{block_id}/{block_id}_MRI.ome.zarr",
            "aparc": f"blocks/{sub_id}/{block_id}/{block_id}_stain-HE.ome.zarr/labels/aparc",
        },
    }
    marker_dir = out_root / "_block_meta" / sub_id
    marker_dir.mkdir(parents=True, exist_ok=True)
    (marker_dir / f"{block_id}.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return meta


def load_block_names(csv_path: Path) -> dict[str, str]:
    mapping: dict[str, str] = {}
    with csv_path.open("r", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            num = row["BLOCK_NUM"].strip()
            name = row["BLOCK_NAME"].strip()
            mapping[f"{int(num):02d}"] = name
    return mapping


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--subject", required=True, choices=sorted(CASE_CONFIG.keys()))
    parser.add_argument("--repo-dir", type=Path, required=True)
    parser.add_argument("--lut", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--manifest-out", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--skip-blocks", nargs="*", default=[])
    parser.add_argument("--only-blocks", nargs="*", default=[])
    args = parser.parse_args()

    cfg = CASE_CONFIG[args.subject]
    case_dir = args.repo_dir / cfg["case_id"]
    hr_dir = case_dir / "histology_hr"
    block_names = load_block_names(case_dir / "block2slab_mapping.csv")

    all_blocks = sorted(p.name for p in hr_dir.iterdir() if p.is_dir() and p.name.isdigit())
    skip_set = {f"{int(b):02d}" for b in args.skip_blocks}
    only_set = {f"{int(b):02d}" for b in args.only_blocks}
    selected = [
        b for b in all_blocks if b not in skip_set and (not only_set or b in only_set)
    ]

    jobs = [
        {
            "sub_id": args.subject,
            "case_id": cfg["case_id"],
            "case_label": cfg["label"],
            "repo": cfg["repo"],
            "commit": cfg["commit"],
            "blk_str": b,
            "block_name": block_names.get(b, f"Block {b}"),
            "block_dir": str(hr_dir / b),
            "lut_path": str(args.lut),
            "out_root": str(args.output_dir),
        }
        for b in selected
    ]

    t0 = time.time()
    print(
        f"[{args.subject} / {cfg['case_id']}] Converting {len(jobs)} blocks with {args.workers} workers...",
        flush=True,
    )
    results: list[dict[str, Any]] = []
    with ProcessPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(_convert_one_block, j): j["blk_str"] for j in jobs}
        for done_i, fut in enumerate(as_completed(futs), 1):
            blk = futs[fut]
            res = fut.result()
            results.append(res)
            tot_gb = sum(r["bytes"] for r in results) / 1e9
            tot_files = sum(r["files"] for r in results)
            print(
                f"  [{args.subject} {done_i}/{len(jobs)}] blk {blk} ({res['block_name']}): "
                f"{res['n_slices']}x{res['shape_l0_zyx'][1]}x{res['shape_l0_zyx'][2]} | "
                f"{res['bytes']/1e6:.0f} MB, {res['files']} files, {res['elapsed_s']}s | "
                f"anatomy={', '.join(res['top_structures'][:3])} | cumul={tot_gb:.2f} GB ({tot_files} files, {time.time()-t0:.0f}s)",
                flush=True,
            )

    results.sort(key=lambda r: int(r["block_num"]))
    args.manifest_out.parent.mkdir(parents=True, exist_ok=True)
    args.manifest_out.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    tot_gb = sum(r["bytes"] for r in results) / 1e9
    tot_files = sum(r["files"] for r in results)
    print(
        f"[{args.subject}] ALL {len(results)} blocks done: {tot_gb:.2f} GB in {tot_files} files ({time.time()-t0:.1f}s)",
        flush=True,
    )


if __name__ == "__main__":
    main()
