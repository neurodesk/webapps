#!/usr/bin/env python3
"""Convert a high-resolution (~7.94 um in-plane) UCL NextBrain tissue block to OME-Zarr v3 (NGFF 0.5).

Downloads slices from a pinned UCL/NextBrain-Case-* commit (or reuses --raw-dir),
crops to the tight tissue bounding box padded to a multiple of 64, and writes four
co-registered 7-level 2D-in-plane OME-Zarr v3 pyramids (HE, LFB, MRI, and
HE/labels/aparc) plus an optional unsharded microscopic ROI example.
"""

from __future__ import annotations

import argparse
import gc
import json
import math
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
CASE1_GITHUB_REPO = "UCL/NextBrain-Case-1"
CASE1_GITHUB_COMMIT = "21b097d599fbeae883119c768ff7897dd438d4d2"

# Exact spacing from P57-16/histology_hr/33/matrix.txt relative to 0.1 mm LR grid
# (LR/HR = 12.598 -> 7.9375 um in-plane; 250 um slice spacing per NextBrain docs).
IN_PLANE_MM = 0.0079375
SLICE_SPACING_MM = 0.25
PAD_MULTIPLE = 64
NUM_LEVELS = 7  # 7.94, 15.88, 31.75, 63.5, 127, 254, 508 um
TILE_EDGE = 256
SHARD_EDGE = 2048
GZIP_LEVEL = 5


def ceil_multiple(n: int, m: int) -> int:
    return ((n + m - 1) // m) * m


def parse_freesurfer_lut(lut_path: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    colors: list[dict[str, Any]] = []
    properties: list[dict[str, Any]] = []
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
    return colors, properties


def downsample2d_box_rgb(slice_cyx: np.ndarray) -> np.ndarray:
    c, h, w = slice_cyx.shape
    out = (
        slice_cyx.reshape(c, h // 2, 2, w // 2, 2)
        .astype(np.uint16)
        .sum(axis=(2, 4))
    )
    return ((out + 2) // 4).astype(np.uint8)


def downsample2d_box_gray(slice_yx: np.ndarray) -> np.ndarray:
    h, w = slice_yx.shape
    out = (
        slice_yx.reshape(h // 2, 2, w // 2, 2)
        .astype(np.uint16)
        .sum(axis=(1, 3))
    )
    return ((out + 2) // 4).astype(np.uint8)


def downsample2d_nearest_u16(slice_yx: np.ndarray) -> np.ndarray:
    return np.ascontiguousarray(slice_yx[::2, ::2])


def create_anisotropic_store(
    out_path: Path,
    name: str,
    n_slices: int,
    base_h: int,
    base_w: int,
    dtype: str,
    is_rgb: bool,
    provenance: dict[str, Any],
    image_label: dict[str, Any] | None = None,
    num_levels: int = NUM_LEVELS,
    use_sharding: bool = True,
) -> tuple[zarr.Group, list[zarr.Array]]:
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

    for lv in range(num_levels):
        factor = 1 << lv
        h = base_h // factor
        w = base_w // factor
        sp_xy = IN_PLANE_MM * factor
        # Nearest-neighbor label decimation keeps index 0 at origin 0; box-mean shifts by (factor - 1)/2 pixels.
        shift_xy = 0.0 if image_label is not None else (factor - 1.0) * IN_PLANE_MM * 0.5
        if is_rgb:
            shape = (3, n_slices, h, w)
            scale = [1.0, SLICE_SPACING_MM, sp_xy, sp_xy]
            translation = [0.0, 0.0, shift_xy, shift_xy]
        else:
            shape = (n_slices, h, w)
            scale = [SLICE_SPACING_MM, sp_xy, sp_xy]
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

        if not use_sharding:
            # Unsharded offline example: single chunk per level
            chunks = shape
            shards = None
        elif lv == num_levels - 1:
            # Coarsest overview: single unsharded chunk across all slices for instant 3-pane startup
            chunks = shape
            shards = None
        elif h <= TILE_EDGE * 2 and w <= TILE_EDGE * 2:
            # Coarse penultimate level: unsharded 1-slice chunks
            c_spatial = (1, min(TILE_EDGE, h), min(TILE_EDGE, w))
            chunks = (3, *c_spatial) if is_rgb else c_spatial
            shards = None
        else:
            # High-res levels: 1-slice 256x256 inner tiles inside 2048x2048 shards for ~50 KB Range fetches
            c_spatial = (1, min(TILE_EDGE, h), min(TILE_EDGE, w))
            s_spatial = (
                1,
                min(SHARD_EDGE, ceil_multiple(h, c_spatial[1])),
                min(SHARD_EDGE, ceil_multiple(w, c_spatial[2])),
            )
            chunks = (3, *c_spatial) if is_rgb else c_spatial
            shards = (3, *s_spatial) if is_rgb else s_spatial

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
    return root, arrays


def store_stats(out_path: Path) -> tuple[int, int]:
    files = [p for p in out_path.rglob("*") if p.is_file()]
    return sum(p.stat().st_size for p in files), len(files)


def convert_block(
    raw_dir: Path,
    out_dir: Path,
    example_dir: Path | None,
    block_id: str = "sub-01-block-33",
    block_label: str = "Case 1 — Block 33 (Hippocampus & Thalamus, ~8 µm)",
) -> None:
    he_files = sorted((raw_dir / "slices_HE").glob("slice_*.webp"))
    n_slices = len(he_files)
    assert n_slices > 0, f"No HE slices found in {raw_dir}"

    # Determine tight tissue bounding box across all HE & LFB slices
    y0, y1, x0, x1 = 10**9, 0, 10**9, 0
    for i in range(n_slices):
        for sub in ("slices_HE", "slices_LFB"):
            bbox = Image.open(raw_dir / sub / f"slice_{i:02d}.webp").getbbox()
            if bbox:
                bx0, by0, bx1, by1 = bbox
                x0, y0 = min(x0, bx0), min(y0, by0)
                x1, y1 = max(x1, bx1), max(y1, by1)

    crop_w = ceil_multiple(x1 - x0, PAD_MULTIPLE)
    crop_h = ceil_multiple(y1 - y0, PAD_MULTIPLE)
    print(
        f"Block {block_id}: {n_slices} slices, tight bbox x=[{x0},{x1}] y=[{y0},{y1}] -> "
        f"padded (H={crop_h}, W={crop_w}), physical_mm=({n_slices*SLICE_SPACING_MM:.2f}, {crop_h*IN_PLANE_MM:.2f}, {crop_w*IN_PLANE_MM:.2f})",
        flush=True,
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    common_prov = {
        "dataset": "NextBrain (BUNGEE-TOOLS) — High-resolution tissue block",
        "subject": "sub-01",
        "block": "33 (P1.3)",
        "source_repo": CASE1_GITHUB_REPO,
        "source_commit": CASE1_GITHUB_COMMIT,
        "openneuro_doi": OPENNEURO_DOI,
        "ucl_doi": UCL_COLLECTION_DOI,
        "paper_doi": PAPER_DOI,
        "in_plane_um": round(IN_PLANE_MM * 1000, 4),
        "slice_spacing_um": round(SLICE_SPACING_MM * 1000, 2),
        "crop_bbox_xy": [x0, y0, x0 + crop_w, y0 + crop_h],
        "y_flipped_for_display_up": True,
    }

    def read_rgb_slice(path: Path) -> np.ndarray:
        im = Image.open(path).convert("RGB")
        # Crop within image bounds and place into zero-padded (crop_h, crop_w, 3)
        im_w, im_h = im.size
        cx1 = min(x0 + crop_w, im_w)
        cy1 = min(y0 + crop_h, im_h)
        cropped = np.asarray(im.crop((x0, y0, cx1, cy1)), dtype=np.uint8)
        canvas = np.zeros((crop_h, crop_w, 3), dtype=np.uint8)
        canvas[: cropped.shape[0], : cropped.shape[1], :] = cropped
        # Flip Y so NVSlide (displayYAxis='up') renders tissue right-side up
        canvas = canvas[::-1, :, :]
        return np.ascontiguousarray(np.transpose(canvas, (2, 0, 1)))

    # 1. H&E RGB pyramid
    t0 = time.time()
    he_out = out_dir / f"{block_id}_stain-HE.ome.zarr"
    _, he_arrays = create_anisotropic_store(
        he_out,
        f"{block_label} — H&E",
        n_slices,
        crop_h,
        crop_w,
        "uint8",
        True,
        {**common_prov, "modality": "histology-hr-HE"},
    )
    for z in range(n_slices):
        cur = read_rgb_slice(raw_dir / "slices_HE" / f"slice_{z:02d}.webp")
        for lv, arr in enumerate(he_arrays):
            arr[:, z, :, :] = cur
            if lv + 1 < len(he_arrays):
                cur = downsample2d_box_rgb(cur)
        if (z + 1) % 6 == 0 or z == n_slices - 1:
            print(f"  [HE] slice {z+1}/{n_slices} ({time.time()-t0:.1f}s)", flush=True)
    zarr.consolidate_metadata(str(he_out))
    b, n = store_stats(he_out)
    print(f"  [HE] done: {b/1e6:.1f} MB in {n} files ({time.time()-t0:.1f}s)", flush=True)
    gc.collect()

    # 2. LFB RGB pyramid
    t0 = time.time()
    lfb_out = out_dir / f"{block_id}_stain-LFB.ome.zarr"
    _, lfb_arrays = create_anisotropic_store(
        lfb_out,
        f"{block_label} — LFB",
        n_slices,
        crop_h,
        crop_w,
        "uint8",
        True,
        {**common_prov, "modality": "histology-hr-LFB"},
    )
    for z in range(n_slices):
        cur = read_rgb_slice(raw_dir / "slices_LFB" / f"slice_{z:02d}.webp")
        for lv, arr in enumerate(lfb_arrays):
            arr[:, z, :, :] = cur
            if lv + 1 < len(lfb_arrays):
                cur = downsample2d_box_rgb(cur)
        if (z + 1) % 6 == 0 or z == n_slices - 1:
            print(f"  [LFB] slice {z+1}/{n_slices} ({time.time()-t0:.1f}s)", flush=True)
    zarr.consolidate_metadata(str(lfb_out))
    b, n = store_stats(lfb_out)
    print(f"  [LFB] done: {b/1e6:.1f} MB in {n} files ({time.time()-t0:.1f}s)", flush=True)
    gc.collect()

    # 3. Co-registered MRI slice pyramid (grayscale uint8)
    t0 = time.time()
    mri_out = out_dir / f"{block_id}_MRI.ome.zarr"
    _, mri_arrays = create_anisotropic_store(
        mri_out,
        f"{block_label} — Ex vivo MRI",
        n_slices,
        crop_h,
        crop_w,
        "uint8",
        False,
        {**common_prov, "modality": "ex-vivo-MRI-hr-section"},
    )
    for z in range(n_slices):
        im = Image.open(raw_dir / "slices_MRI" / f"slice_{z:02d}.webp").convert("L")
        im_w, im_h = im.size
        cx1 = min(x0 + crop_w, im_w)
        cy1 = min(y0 + crop_h, im_h)
        cropped = np.asarray(im.crop((x0, y0, cx1, cy1)), dtype=np.uint8)
        canvas = np.zeros((crop_h, crop_w), dtype=np.uint8)
        canvas[: cropped.shape[0], : cropped.shape[1]] = cropped
        cur = np.ascontiguousarray(canvas[::-1, :])
        for lv, arr in enumerate(mri_arrays):
            arr[z, :, :] = cur
            if lv + 1 < len(mri_arrays):
                cur = downsample2d_box_gray(cur)
        if (z + 1) % 12 == 0 or z == n_slices - 1:
            print(f"  [MRI] slice {z+1}/{n_slices} ({time.time()-t0:.1f}s)", flush=True)
    zarr.consolidate_metadata(str(mri_out))
    b, n = store_stats(mri_out)
    print(f"  [MRI] done: {b/1e6:.1f} MB in {n} files ({time.time()-t0:.1f}s)", flush=True)
    gc.collect()

    # 4. NGFF 0.5 registered anatomical labels inside HE/labels/aparc
    t0 = time.time()
    colors, properties = parse_freesurfer_lut(raw_dir / "sub-01_lut.txt")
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
    image_label = {
        "version": "0.5",
        "colors": colors,
        "properties": properties,
        "source": {"image": "../../"},
    }
    _, lbl_arrays = create_anisotropic_store(
        lbl_out,
        f"{block_label} — Anatomical labels",
        n_slices,
        crop_h,
        crop_w,
        "uint16",
        False,
        {**common_prov, "modality": "manual-segmentation-hr-aparc"},
        image_label=image_label,
    )
    for z in range(n_slices):
        npz_path = raw_dir / "slices_labels_npz" / f"slice_{z:02d}.npz"
        canvas = np.zeros((crop_h, crop_w), dtype=np.uint16)
        if npz_path.exists():
            raw_lbl = np.load(npz_path)["data"].astype(np.uint16, copy=False)
            rh, rw = raw_lbl.shape
            cy1 = min(y0 + crop_h, rh)
            cx1 = min(x0 + crop_w, rw)
            sub = raw_lbl[y0:cy1, x0:cx1]
            canvas[: sub.shape[0], : sub.shape[1]] = sub
        cur = np.ascontiguousarray(canvas[::-1, :])
        for lv, arr in enumerate(lbl_arrays):
            arr[z, :, :] = cur
            if lv + 1 < len(lbl_arrays):
                cur = downsample2d_nearest_u16(cur)
        if (z + 1) % 12 == 0 or z == n_slices - 1:
            print(f"  [aparc] slice {z+1}/{n_slices} ({time.time()-t0:.1f}s)", flush=True)
    zarr.consolidate_metadata(str(he_out))
    zarr.consolidate_metadata(str(lbl_out))
    b, n = store_stats(lbl_out)
    print(f"  [aparc] done: {b/1e6:.1f} MB in {n} files ({time.time()-t0:.1f}s)", flush=True)

    # 5. Optional crisp microscopic ~8 um hippocampal ROI example (3 slices x 2048x2048, LFB)
    if example_dir is not None:
        t0 = time.time()
        # Centered directly on the Block 33 hippocampal CA1/CA3/dentate swirl (x=2910, y=6891)
        ex_x0, ex_y0, ex_size = 1886, 5867, 2048
        ex_slices = [17, 18, 19]
        _, ex_arrays = create_anisotropic_store(
            example_dir,
            "NextBrain Case 1 Hippocampus LFB (~8 µm)",
            len(ex_slices),
            ex_size,
            ex_size,
            "uint8",
            True,
            {
                **common_prov,
                "modality": "histology-hr-LFB-hippocampus-roi",
                "roi_slices": ex_slices,
                "roi_bbox_xy": [ex_x0, ex_y0, ex_x0 + ex_size, ex_y0 + ex_size],
            },
            num_levels=4,  # 2048, 1024, 512, 256 (7.94, 15.88, 31.75, 63.5 um)
            use_sharding=False,
        )
        for zi, src_z in enumerate(ex_slices):
            im = Image.open(raw_dir / "slices_LFB" / f"slice_{src_z:02d}.webp").convert("RGB")
            cropped = np.asarray(
                im.crop((ex_x0, ex_y0, ex_x0 + ex_size, ex_y0 + ex_size)),
                dtype=np.uint8,
            )
            cur = np.ascontiguousarray(np.transpose(cropped[::-1, :, :], (2, 0, 1)))
            for lv, arr in enumerate(ex_arrays):
                arr[:, zi, :, :] = cur
                if lv + 1 < len(ex_arrays):
                    cur = downsample2d_box_rgb(cur)
        zarr.consolidate_metadata(str(example_dir))
        b, n = store_stats(example_dir)
        print(
            f"  [8um hippo example] {b/1e6:.2f} MB in {n} files at {example_dir} ({time.time()-t0:.1f}s)",
            flush=True,
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--example-dir", type=Path, default=None)
    args = parser.parse_args()
    convert_block(args.raw_dir, args.output_dir, args.example_dir)


if __name__ == "__main__":
    main()
