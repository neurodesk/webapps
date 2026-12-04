#!/usr/bin/env python3
"""Convert UCL Figshare NextBrain (10.5522/04/24243835.v1) archives to OME-Zarr v3 (NGFF 0.5).

Supports three subcommands:
  - atlas:     3dAtlas.zip -> atlas/nextbrain-atlas_prob-rgb.ome.zarr (+ labels/argmax + lut.txt)
  - mri:       MRI.zip -> sub-0X/sub-0X_T2w.ome.zarr (full-extent RAS+ 0.4 mm ex vivo T2w MRI)
  - blockface: BlockFacePhotoBlocks.zip -> blockface/sub-0X/<sub-0X>_blockface-<NAME>.ome.zarr
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor, as_completed
import gc
import hashlib
import json
import os
import shutil
import time
import zipfile
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from scipy.ndimage import affine_transform
import zarr
from zarr.codecs import GzipCodec

UCL_COLLECTION_DOI = "10.5522/04/24243835.v1"
PAPER_DOI = "10.1038/s41586-025-09708-2"
FIGSHARE_FILES = {
    "3dAtlas.zip": {"id": 42561616, "md5": "70ea45339d24e151d2247bc0b0944f5a"},
    "MRI.zip": {"id": 42561622, "md5": "00aeef43108f97c41950cb2a1ed966ea"},
    "BlockFacePhotoBlocks.zip": {"id": 42561628, "md5": "ed5cbe16aac58e8850d3ebb15e21f153"},
}

CASE_TO_SUBJECT = {
    "P57-16": ("sub-01", "Case 1 (sub-01, P57-16)"),
    "P41-16": ("sub-02", "Case 2 (sub-02, P41-16)"),
    "P58-16": ("sub-03", "Case 3 (sub-03, P58-16)"),
    "P85-18": ("sub-04", "Case 4 (sub-04, P85-18)"),
    "EXT9-19": ("sub-05", "Case 5 (sub-05, EX9-19)"),
    "EX9-19": ("sub-05", "Case 5 (sub-05, EX9-19)"),
}

PAD_MULTIPLE = 16
INNER_CHUNK = 64
SHARD_EDGE = 256
GZIP_LEVEL = 1


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(4 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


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


def downsample_box2_rgb(arr: np.ndarray) -> np.ndarray:
    out = arr[:, 0::2, 0::2, 0::2].astype(np.uint16)
    out += arr[:, 0::2, 0::2, 1::2]
    out += arr[:, 0::2, 1::2, 0::2]
    out += arr[:, 0::2, 1::2, 1::2]
    out += arr[:, 1::2, 0::2, 0::2]
    out += arr[:, 1::2, 0::2, 1::2]
    out += arr[:, 1::2, 1::2, 0::2]
    out += arr[:, 1::2, 1::2, 1::2]
    out += 4
    out >>= 3
    return out.astype(np.uint8)


def downsample_box2_u16(arr: np.ndarray) -> np.ndarray:
    out = arr[0::2, 0::2, 0::2].astype(np.uint32)
    out += arr[0::2, 0::2, 1::2]
    out += arr[0::2, 1::2, 0::2]
    out += arr[0::2, 1::2, 1::2]
    out += arr[1::2, 0::2, 0::2]
    out += arr[1::2, 0::2, 1::2]
    out += arr[1::2, 1::2, 0::2]
    out += arr[1::2, 1::2, 1::2]
    out += 4
    out >>= 3
    return out.astype(np.uint16)


def downsample_nearest2_u16(arr: np.ndarray) -> np.ndarray:
    return np.ascontiguousarray(arr[::2, ::2, ::2])


def write_multiscale_store(
    out_path: Path,
    name: str,
    levels_data: list[np.ndarray],
    spacings_zyx_mm: list[tuple[float, float, float]],
    origin_xyz_mm: np.ndarray,
    base_spacing_zyx_mm: tuple[float, float, float],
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
    bz, by, bx = base_spacing_zyx_mm

    for idx, (arr, (sz, sy, sx)) in enumerate(zip(levels_data, spacings_zyx_mm)):
        if image_label is not None:
            shift_z = shift_y = shift_x = 0.0
        else:
            shift_z = (sz / bz - 1.0) * bz * 0.5
            shift_y = (sy / by - 1.0) * by * 0.5
            shift_x = (sx / bx - 1.0) * bx * 0.5
        tx = float(origin_xyz_mm[0] + shift_x)
        ty = float(origin_xyz_mm[1] + shift_y)
        tz = float(origin_xyz_mm[2] + shift_z)
        if is_rgb:
            scale = [1.0, float(sz), float(sy), float(sx)]
            translation = [0.0, tz, ty, tx]
            spatial_shape = arr.shape[1:]
        else:
            scale = [float(sz), float(sy), float(sx)]
            translation = [tz, ty, tx]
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

        needs_sharding = use_sharding and any(d > INNER_CHUNK * 2 for d in spatial_shape)
        c_spatial = tuple(min(INNER_CHUNK, d) for d in spatial_shape)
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
    zarr.consolidate_metadata(str(out_path))

    total_bytes = sum(p.stat().st_size for p in out_path.rglob("*") if p.is_file())
    file_count = sum(1 for p in out_path.rglob("*") if p.is_file())
    return {
        "path": str(out_path),
        "bytes": total_bytes,
        "files": file_count,
        "levels": [
            {"level": i, "shape": list(a.shape), "spacing_zyx_mm": list(s)}
            for i, (a, s) in enumerate(zip(levels_data, spacings_zyx_mm))
        ],
    }


def convert_atlas(atlas_dir: Path, out_dir: Path) -> dict[str, Any]:
    t0 = time.time()
    rgb_path = atlas_dir / "atlas.labels.rgb.nii.gz"
    argmax_path = atlas_dir / "atlas.labels.argmax.nii.gz"
    lut_path = atlas_dir / "lut.freeview.txt"

    atlas_out_dir = out_dir / "atlas"
    atlas_out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(lut_path, atlas_out_dir / "lut.txt")

    rgb_img = nib.load(str(rgb_path))
    ref_affine = rgb_img.affine.astype(np.float64)
    nx, ny, nz, nc = rgb_img.shape
    assert nc == 3, f"Expected 3 RGB channels, got {rgb_img.shape}"
    px, py, pz = ceil_multiple(nx, PAD_MULTIPLE), ceil_multiple(ny, PAD_MULTIPLE), ceil_multiple(nz, PAD_MULTIPLE)
    origin_xyz = ref_affine[:3, 3]

    # Convert RGB probability-weighted volume channel-by-channel to keep peak RAM low
    rgb_data = np.asarray(rgb_img.dataobj)
    l0 = np.zeros((3, pz, py, px), dtype=np.uint8)
    for c in range(3):
        ch = np.nan_to_num(rgb_data[..., c], nan=0.0, posinf=255.0, neginf=0.0)
        q = np.clip(np.rint(ch), 0, 255).astype(np.uint8)
        l0[c, :nz, :ny, :nx] = np.transpose(q, (2, 1, 0))
    del rgb_data
    gc.collect()

    l1 = downsample_box2_rgb(l0)
    l2 = downsample_box2_rgb(l1)
    l3 = downsample_box2_rgb(l2)

    rgb_store = atlas_out_dir / "nextbrain-atlas_prob-rgb.ome.zarr"
    rgb_info = write_multiscale_store(
        out_path=rgb_store,
        name="NextBrain Probabilistic Atlas (0.2 mm) — Probability RGB",
        levels_data=[l0, l1, l2, l3],
        spacings_zyx_mm=[(0.2, 0.2, 0.2), (0.4, 0.4, 0.4), (0.8, 0.8, 0.8), (1.6, 1.6, 1.6)],
        origin_xyz_mm=origin_xyz,
        base_spacing_zyx_mm=(0.2, 0.2, 0.2),
        is_rgb=True,
        provenance={
            "dataset": "NextBrain (BUNGEE-TOOLS) — 3D Probabilistic Atlas",
            "modality": "probabilistic-atlas-rgb",
            "ucl_doi": UCL_COLLECTION_DOI,
            "paper_doi": PAPER_DOI,
            "source_archive": "3dAtlas.zip",
            "source_archive_md5": FIGSHARE_FILES["3dAtlas.zip"]["md5"],
            "source_file": rgb_path.name,
            "source_sha256": sha256_file(rgb_path),
            "source_shape_xyz": [nx, ny, nz],
            "padded_shape_xyz": [px, py, pz],
            "orientation": "RAS+",
        },
    )
    print(f"[3dAtlas RGB] {rgb_info['bytes']/1e6:.1f} MB in {rgb_info['files']} files ({time.time()-t0:.1f}s)", flush=True)
    del l0, l1, l2, l3
    gc.collect()

    # Hard maximum-probability segmentation as NGFF 0.5 image-label under labels/argmax
    t1 = time.time()
    am_img = nib.load(str(argmax_path))
    assert np.allclose(am_img.affine, ref_affine, atol=1e-4), "argmax affine mismatch"
    am_raw = np.squeeze(np.asarray(am_img.dataobj))
    am_u16 = np.clip(np.rint(np.nan_to_num(am_raw, nan=0.0)), 0, 65535).astype(np.uint16)
    del am_raw
    pad_am = np.zeros((px, py, pz), dtype=np.uint16)
    pad_am[:nx, :ny, :nz] = am_u16
    del am_u16
    al0 = np.ascontiguousarray(np.transpose(pad_am, (2, 1, 0)))
    del pad_am
    unique_ids = np.unique(al0)
    al1 = downsample_nearest2_u16(al0)
    al2 = downsample_nearest2_u16(al1)
    al3 = downsample_nearest2_u16(al2)

    colors, properties = parse_freesurfer_lut(lut_path)
    labels_dir = rgb_store / "labels"
    labels_dir.mkdir(parents=True, exist_ok=True)
    (labels_dir / "zarr.json").write_text(
        json.dumps(
            {
                "zarr_format": 3,
                "node_type": "group",
                "attributes": {"ome": {"version": "0.5", "labels": ["argmax"]}},
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    lbl_info = write_multiscale_store(
        out_path=labels_dir / "argmax",
        name="NextBrain Probabilistic Atlas (0.2 mm) — Maximum-probability labels",
        levels_data=[al0, al1, al2, al3],
        spacings_zyx_mm=[(0.2, 0.2, 0.2), (0.4, 0.4, 0.4), (0.8, 0.8, 0.8), (1.6, 1.6, 1.6)],
        origin_xyz_mm=origin_xyz,
        base_spacing_zyx_mm=(0.2, 0.2, 0.2),
        is_rgb=False,
        provenance={
            "dataset": "NextBrain (BUNGEE-TOOLS) — 3D Probabilistic Atlas",
            "modality": "probabilistic-atlas-argmax",
            "ucl_doi": UCL_COLLECTION_DOI,
            "paper_doi": PAPER_DOI,
            "source_archive": "3dAtlas.zip",
            "source_archive_md5": FIGSHARE_FILES["3dAtlas.zip"]["md5"],
            "source_file": argmax_path.name,
            "source_sha256": sha256_file(argmax_path),
            "source_shape_xyz": [nx, ny, nz],
            "padded_shape_xyz": [px, py, pz],
            "orientation": "RAS+",
            "unique_label_count": int(len(unique_ids)),
            "max_label_id": int(unique_ids[-1]),
        },
        image_label={
            "version": "0.5",
            "colors": colors,
            "properties": properties,
            "source": {"image": "../../"},
        },
    )
    zarr.consolidate_metadata(str(rgb_store))
    print(f"[3dAtlas argmax] {lbl_info['bytes']/1e6:.1f} MB in {lbl_info['files']} files ({len(unique_ids)} IDs, {time.time()-t1:.1f}s)", flush=True)
    return {"rgb": rgb_info, "argmax": lbl_info}


def convert_mri(mri_dir: Path, out_dir: Path) -> dict[str, Any]:
    results: dict[str, Any] = {}
    for case_name in ["P57-16", "P41-16", "P58-16", "P85-18", "EXT9-19"]:
        nii_path = mri_dir / case_name / "mri.nii.gz"
        if not nii_path.exists():
            raise FileNotFoundError(nii_path)
        sub_id, label = CASE_TO_SUBJECT[case_name]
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

        out_path = out_dir / sub_id / f"{sub_id}_T2w.ome.zarr"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        info = write_multiscale_store(
            out_path=out_path,
            name=f"{label} — Ex vivo T2w MRI (0.4 mm)",
            levels_data=[l0, l1, l2],
            spacings_zyx_mm=[(0.4, 0.4, 0.4), (0.8, 0.8, 0.8), (1.6, 1.6, 1.6)],
            origin_xyz_mm=min_ras,
            base_spacing_zyx_mm=(0.4, 0.4, 0.4),
            is_rgb=False,
            provenance={
                "dataset": "NextBrain (BUNGEE-TOOLS) — Ex vivo T2w MRI",
                "subject": sub_id,
                "case_id": case_name,
                "modality": "ex-vivo-T2w-MRI",
                "ucl_doi": UCL_COLLECTION_DOI,
                "paper_doi": PAPER_DOI,
                "source_archive": "MRI.zip",
                "source_archive_md5": FIGSHARE_FILES["MRI.zip"]["md5"],
                "source_file": f"MRI/{case_name}/mri.nii.gz",
                "source_sha256": sha256_file(nii_path),
                "source_shape_xyz": list(src_shape),
                "source_voxel_spacing_mm": src_pixdim,
                "source_affine": np.round(src_affine, 6).tolist(),
                "full_extent_ras": True,
                "interpolation": "trilinear",
                "orientation": "RAS+",
                "intensity_quantization": {"slope": scale, "intercept": 0.0, "max_value": max_val},
            },
        )
        print(f"[{sub_id} T2w] {info['bytes']/1e6:.1f} MB in {info['files']} files (shape={target_shape_xyz}, max={max_val:.1f}, {time.time()-t0:.1f}s)", flush=True)
        results[sub_id] = info
        del l0, l1, l2
        gc.collect()
    return results


def _convert_one_blockface(args: tuple[str, str, str]) -> dict[str, Any]:
    zip_path_str, member_name, out_root_str = args
    out_root = Path(out_root_str)
    # member_name: BlockFacePhotoBlocks/<CASE>/<CASE>_<BLOCK_NAME>.nii.gz
    parts = Path(member_name).parts
    case_name = parts[1]
    filename = parts[2]
    stem = filename[:-len(".nii.gz")] if filename.endswith(".nii.gz") else Path(filename).stem
    block_name = stem.split("_", 1)[1] if "_" in stem else stem
    sub_id, case_label = CASE_TO_SUBJECT[case_name]

    out_path = out_root / "blockface" / sub_id / f"{sub_id}_blockface-{block_name}.ome.zarr"
    out_path.parent.mkdir(parents=True, exist_ok=True)

    # Extract into local temp file in /storage/tmp so nibabel can read gzipped NIfTI
    tmp_nii = out_path.parent / f".tmp_{os.getpid()}_{filename}"
    try:
        with zipfile.ZipFile(zip_path_str) as zf:
            tmp_nii.write_bytes(zf.read(member_name))
        img = nib.load(str(tmp_nii))
        data = np.asarray(img.dataobj)
        zooms = [float(z) for z in img.header.get_zooms()]
        # Expected shape: (nx, ny, nz, 3) -> RGB cassette 740x520x(N_slices)x3 at 0.1 x 0.1 x 0.025 mm
        if data.ndim != 4 or data.shape[3] != 3:
            print(f"  SKIPPING malformed upstream blockface {member_name}: shape={data.shape}", flush=True)
            return None
        if not np.any(data > 0):
            print(f"  SKIPPING all-zero upstream blockface {member_name}", flush=True)
            return None
        nx, ny, nz, _ = data.shape
        dx, dy, dz = zooms[0] or 0.1, zooms[1] or 0.1, zooms[2] or 0.025
        # Tight non-zero bbox along X, Y, Z to remove empty cassette margins while preserving geometry
        mask_xy = np.any(data > 0, axis=(2, 3))
        xs = np.flatnonzero(mask_xy.any(axis=1))
        ys = np.flatnonzero(mask_xy.any(axis=0))
        if len(xs) == 0 or len(ys) == 0:
            x0, x1, y0, y1 = 0, nx, 0, ny
        else:
            x0, x1 = int(xs[0]), int(xs[-1]) + 1
            y0, y1 = int(ys[0]), int(ys[-1]) + 1
        crop = data[x0:x1, y0:y1, :, :]
        del data
        cnx, cny, cnz, _ = crop.shape
        # Pad to multiple of 8 (3 pyramid levels: 0, 1, 2)
        px = ceil_multiple(cnx, 8)
        py = ceil_multiple(cny, 8)
        pz = ceil_multiple(cnz, 8)

        l0 = np.zeros((3, pz, py, px), dtype=np.uint8)
        for c in range(3):
            ch = crop[..., c]
            if ch.dtype != np.uint8:
                ch = np.clip(np.rint(np.nan_to_num(ch, nan=0.0)), 0, 255).astype(np.uint8)
            l0[c, :cnz, :cny, :cnx] = np.transpose(ch, (2, 1, 0))
        del crop

        l1 = downsample_box2_rgb(l0)
        l2 = downsample_box2_rgb(l1)
        levels = [l0, l1, l2]
        spacings = [
            (dz, dy, dx),
            (dz * 2.0, dy * 2.0, dx * 2.0),
            (dz * 4.0, dy * 4.0, dx * 4.0),
        ]
        # Add level 3 if still large enough
        if min(l2.shape[1:]) >= 32 and all(d % 2 == 0 for d in l2.shape[1:]):
            l3 = downsample_box2_rgb(l2)
            levels.append(l3)
            spacings.append((dz * 8.0, dy * 8.0, dx * 8.0))

        origin_xyz = np.array([x0 * dx, y0 * dy, 0.0], dtype=np.float64)
        info = write_multiscale_store(
            out_path=out_path,
            name=f"{case_label} — Blockface {block_name} (0.1 mm × 25 µm)",
            levels_data=levels,
            spacings_zyx_mm=spacings,
            origin_xyz_mm=origin_xyz,
            base_spacing_zyx_mm=(dz, dy, dx),
            is_rgb=True,
            provenance={
                "dataset": "NextBrain (BUNGEE-TOOLS) — 3D Blockface Photographs",
                "subject": sub_id,
                "case_id": case_name,
                "block_name": block_name,
                "modality": "blockface-3d-rgb",
                "ucl_doi": UCL_COLLECTION_DOI,
                "paper_doi": PAPER_DOI,
                "source_archive": "BlockFacePhotoBlocks.zip",
                "source_archive_md5": FIGSHARE_FILES["BlockFacePhotoBlocks.zip"]["md5"],
                "source_file": member_name,
                "source_shape_xyz": [nx, ny, nz],
                "crop_bbox_xy": [x0, y0, x1, y1],
                "voxel_spacing_xyz_mm": [dx, dy, dz],
            },
        )
        return {
            "subject": sub_id,
            "case_id": case_name,
            "block_name": block_name,
            "store_relpath": f"blockface/{sub_id}/{sub_id}_blockface-{block_name}.ome.zarr",
            "bytes": info["bytes"],
            "files": info["files"],
            "shape_l0": list(l0.shape),
            "spacing_zyx_mm": [dz, dy, dx],
        }
    finally:
        if tmp_nii.exists():
            tmp_nii.unlink()


def convert_blockface(zip_path: Path, out_dir: Path, workers: int = 8) -> list[dict[str, Any]]:
    t0 = time.time()
    with zipfile.ZipFile(zip_path) as zf:
        members = sorted(
            n for n in zf.namelist() if n.endswith(".nii.gz") and not Path(n).name.startswith(".")
        )
    print(f"Converting {len(members)} blockface 3D RGB volumes with {workers} workers...", flush=True)
    jobs = [(str(zip_path), m, str(out_dir)) for m in members]
    results: list[dict[str, Any]] = []
    with ProcessPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_convert_one_blockface, j) for j in jobs]
        for idx, fut in enumerate(as_completed(futs), 1):
            res = fut.result()
            if res is not None:
                results.append(res)
            if idx % 20 == 0 or idx == len(members):
                tot_gb = sum(r["bytes"] for r in results) / 1e9
                tot_files = sum(r["files"] for r in results)
                print(
                    f"  [blockface] {idx}/{len(members)} done | {tot_gb:.2f} GB in {tot_files} files ({time.time()-t0:.1f}s)",
                    flush=True,
                )
    results.sort(key=lambda r: (r["subject"], r["block_name"]))
    return results


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["atlas", "mri", "blockface"])
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--manifest-out", type=Path, default=None)
    args = parser.parse_args()

    if args.mode == "atlas":
        res = convert_atlas(args.input, args.output_dir)
    elif args.mode == "mri":
        res = convert_mri(args.input, args.output_dir)
    else:
        res = convert_blockface(args.input, args.output_dir, workers=args.workers)

    if args.manifest_out:
        args.manifest_out.parent.mkdir(parents=True, exist_ok=True)
        args.manifest_out.write_text(json.dumps(res, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
