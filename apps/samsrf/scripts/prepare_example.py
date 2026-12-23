#!/usr/bin/env python3
"""Prepare a compact fsaverage5 (10,242-vertex) 2-run SamSrf X001 retinotopy example.

Cuts the 785.7 MB 6-run native-surface (134,260-vertex) x001-bars bundle by ~50x down to
~15-17 MB while preserving EVERY SamSrf analysis mode:
- Forward pRF (prf) & Reverse-correlation pRF (rc): 2 full 250-TR sweeping-bar runs
  resampled from X001 native lh.sphere.reg onto canonical FreeSurfer fsaverage5 (10,242
  vertices) using area-preserving Voronoi spherical pooling, plus matching lh.V123.label
  ROI and original aps_Bars.mat apertures.
- Split-half noise ceiling: 2 runs preserve SamSrf's exact split-half noise ceiling.
- Connective Fields (cf): Whole-surface 10,242-vertex coverage preserves global-signal
  correction, paired with fsaverage5 lh.V1_seed.label, lh_benson.gii (polar, eccentricity,
  visual area), lh.white, lh.inflated, lh.curv, and lh.area (all exactly 10,242 vertices).

Upstream sources (all pinned, verified SHA-256):
- SamSrf X001 runs, Benson template, V123/V1_seed labels, aps_Bars.mat (OSF h92mr, CC-BY-4.0,
  already mirrored in neurodeskorg/webapps).
- X001/surf/lh.sphere.reg extracted deterministically via byte-range from OSF h92mr
  Example_Dataset.zip (CC-BY-4.0, ~2.5 MB compressed).
- Canonical FreeSurfer fsaverage5 10k left-hemisphere surfaces (white, sphere, curv from
  TemplateFlow tpl-fsaverage; inflated, area from nilearn/nilearn BSD-3-Clause).
"""

from __future__ import annotations

import argparse
import gzip
import struct
import sys
import urllib.request
import zlib
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.spatial import cKDTree

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "samsrf"
EXAMPLE_ID = "bars-fsaverage5"
REPLACES_BYTES = 785_733_633

HF_FULL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "702c48a3204d546abc28f0da625fd9672c8e3b1f/samsrf/example-full"
)
HF_EX = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "ffa0486c3e716e257551c1ae9471ea996b19be59/samsrf/example"
)

X001_SOURCES = {
    "run1": (f"{HF_FULL}/lh_uBars1.gii", "5def0707a842514ea060d925d768b0f234bbd32cef429fd1cd5141118f94c3b3"),
    "run2": (f"{HF_FULL}/lh_uBars2.gii", "bc27861c00e067dbb1023dc8cb6dd30dd8eecbb9db18bdd49985f09a47330109"),
    "aps": (f"{HF_EX}/aps_Bars.mat", "901749ddd3643c60a02ed620ecb8237955af94a54c86679d425f5a8d3ea2d638"),
    "roi": (f"{HF_EX}/lh.V123.label", "4a248c6862d5858eb4a4379918222afe9055164e802c749df2f0ce528a5c348f"),
    "seed": (f"{HF_EX}/lh.V1_seed.label", "a72a0f3b863f7b374764d17bcd7a4bc461821019d514bfa29c74f6b49645944a"),
    "benson": (f"{HF_EX}/lh_benson.gii", "719b670e3c5d3d24861f3d3f88c5889afc6197f3e4e5bb3a92620c9b6a181853"),
}

# OSF h92mr Example_Dataset.zip byte-range for X001/surf/lh.sphere.reg
OSF_ZIP_URL = "https://osf.io/download/6b15c29ad2873db1ca64ed84/"
OSF_SPHERE_REG_OFFSET = 1_881_624_329
OSF_SPHERE_REG_CSIZE = 2_541_191
OSF_SPHERE_REG_USIZE = 4_836_423
OSF_SPHERE_REG_SHA256 = "c1e495d429aba7acac4ea4d36be676c1d0aa2a84ab4fb7d916cf5e6547fe4985"

# Canonical fsaverage5 (10,242 vertices) left hemisphere surfaces
TFLOW_BASE = "https://templateflow.s3.amazonaws.com/tpl-fsaverage"
NILEARN_COMMIT = "5fda1b5e3d90f3171f7f99715c1d669d8178708a"
NILEARN_BASE = f"https://raw.githubusercontent.com/nilearn/nilearn/{NILEARN_COMMIT}/nilearn/datasets/data/fsaverage5"

FSA5_URLS = {
    "white": (f"{TFLOW_BASE}/tpl-fsaverage_hemi-L_den-10k_white.surf.gii", "ee707e6eaee1a4c9ce7abbb9a3a22bb1d47d4452259bf2c5c9cd269c325a3f8f"),
    "sphere": (f"{TFLOW_BASE}/tpl-fsaverage_hemi-L_den-10k_sphere.surf.gii", "421d73e12a9cdce3224327601b73b0bf475943665854b4dc61869a8d93f23a8d"),
    "curv": (f"{TFLOW_BASE}/tpl-fsaverage_hemi-L_den-10k_curv.shape.gii", "ce934ff3501a4db560d6a5773ef4fdc50b8e56b52deb2c263c91c50efdc3e834"),
    "inflated": (f"{NILEARN_BASE}/infl_left.gii.gz", "1a571c9d598a476a202c7295c235a709de63360047b92c0e7b75ed18b0f37e74"),
    "area": (f"{NILEARN_BASE}/area_left.gii.gz", "05625976796479e9c51c21e9e4a43b250f223297e0c1acc2e598d6be74c20034"),
}

EXPECTED_FSA5_VERTS = 10_242


def fetch_osf_sphere_reg(cache_dir: Path) -> tuple[Path, str]:
    target = cache_dir / "X001_lh.sphere.reg"
    if target.is_file() and target.stat().st_size == OSF_SPHERE_REG_USIZE:
        digest = common.sha256_file(target)
        if digest == OSF_SPHERE_REG_SHA256:
            return target, digest

    # Resolve OSF redirect first, then fetch exact local header + compressed payload
    req_head = urllib.request.Request(OSF_ZIP_URL, method="HEAD", headers={"User-Agent": common.USER_AGENT})
    with urllib.request.urlopen(req_head, timeout=60) as resp:
        final_url = resp.geturl()

    start = OSF_SPHERE_REG_OFFSET
    end = start + 256 + OSF_SPHERE_REG_CSIZE
    req = urllib.request.Request(
        final_url,
        headers={"User-Agent": common.USER_AGENT, "Range": f"bytes={start}-{end}"},
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        buf = resp.read()
    sig, _, _, method, _, _, crc_expected, csize, _usize, fnlen, exlen = struct.unpack_from(
        "<4sHHHHHIIIHH", buf, 0
    )
    if sig != b"PK\x03\x04":
        raise RuntimeError(f"Expected ZIP local header at offset {start}, got {sig!r}")
    fname = buf[30 : 30 + fnlen].decode("utf-8", "replace")
    if not fname.endswith("lh.sphere.reg"):
        raise RuntimeError(f"Unexpected ZIP member at offset {start}: {fname}")
    actual_csize = csize if csize > 0 else OSF_SPHERE_REG_CSIZE
    comp = buf[30 + fnlen + exlen : 30 + fnlen + exlen + actual_csize]
    raw = zlib.decompress(comp, -15) if method == 8 else comp
    if len(raw) != OSF_SPHERE_REG_USIZE:
        raise RuntimeError(f"Decompressed lh.sphere.reg size {len(raw)} != {OSF_SPHERE_REG_USIZE}")
    if crc_expected and (zlib.crc32(raw) & 0xFFFFFFFF) != crc_expected:
        raise RuntimeError("CRC-32 mismatch for X001/surf/lh.sphere.reg")

    digest = common.sha256_bytes(raw)
    if digest != OSF_SPHERE_REG_SHA256:
        raise ValueError(f"SHA-256 mismatch for X001/surf/lh.sphere.reg: {digest}")
    cache_dir.mkdir(parents=True, exist_ok=True)
    target.write_bytes(raw)
    return target, digest


def load_gifti(path: Path) -> nib.gifti.GiftiImage:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return nib.gifti.GiftiImage.from_bytes(raw)


def parse_fs_label(path: Path) -> dict[int, float]:
    lines = [ln.strip() for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    # Line 0: comment, Line 1: count, remaining: vtx x y z val
    out: dict[int, float] = {}
    for ln in lines[2:]:
        parts = ln.split()
        if len(parts) >= 5:
            out[int(parts[0])] = float(parts[4])
    return out


def write_fs_label(path: Path, vertices: list[int], white_coords: np.ndarray, values: dict[int, float], comment: str) -> None:
    lines = [f"#!ascii label {comment}", str(len(vertices))]
    for v in vertices:
        x, y, z = white_coords[v]
        val = values.get(v, 0.0)
        lines.append(f"{v}  {x:.3f}  {y:.3f}  {z:.3f} {val:.6f}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


FSA5_CREATE_STAMP = "created by neurodesk-webapps samsrf prepare_example.py"
FSA5_VOLUME_INFO = {
    "head": np.array([2, 0, 20], dtype=np.int32),
    "valid": "1  # volume info valid",
    "filename": "fsaverage5",
    "volume": np.array([256, 256, 256], dtype=np.int32),
    "voxelsize": np.array([1.0, 1.0, 1.0], dtype=np.float64),
    "xras": np.array([-1.0, 0.0, 0.0], dtype=np.float64),
    "yras": np.array([0.0, 0.0, -1.0], dtype=np.float64),
    "zras": np.array([0.0, 1.0, 0.0], dtype=np.float64),
    "cras": np.array([0.0, 0.0, 0.0], dtype=np.float64),
}


def write_fs_geometry(path: Path, coords: np.ndarray, faces: np.ndarray) -> None:
    nib.freesurfer.io.write_geometry(
        str(path),
        coords.astype(np.float32),
        faces.astype(np.int32),
        create_stamp=FSA5_CREATE_STAMP,
        volume_info=FSA5_VOLUME_INFO,
    )


def write_fs_morph(path: Path, values: np.ndarray) -> None:
    nib.freesurfer.io.write_morph_data(str(path), values.astype(np.float32))


def save_gifti_timeseries(path: Path, data_t_by_v: np.ndarray) -> None:
    """Write a deterministic GIfTI time-series with GZipBase64Binary (encoding=3) matching SamSrf."""
    darrays = []
    for t in range(data_t_by_v.shape[0]):
        arr = np.ascontiguousarray(data_t_by_v[t], dtype=np.float32)
        da = nib.gifti.GiftiDataArray(
            data=arr,
            intent="NIFTI_INTENT_TIME_SERIES",
            datatype="NIFTI_TYPE_FLOAT32",
            encoding="GZipBase64Binary",
            endian="LittleEndian",
            meta=nib.gifti.GiftiMetaData({"TimeStep": "0.000000"}),
        )
        darrays.append(da)
    gii = nib.gifti.GiftiImage(darrays=darrays)
    path.write_bytes(gii.to_bytes())


def unit_sphere(coords: np.ndarray) -> np.ndarray:
    v = np.asarray(coords, dtype=np.float64)
    norms = np.linalg.norm(v, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return v / norms


def prepare(staging_root: Path, cache_root: Path) -> Path:
    cache_dir = cache_root / "downloads" / APP_ID
    cache_dir.mkdir(parents=True, exist_ok=True)

    # Fetch X001 files with strict SHA-256 verification
    x001_paths: dict[str, tuple[Path, str]] = {}
    for key, (url, sha) in X001_SOURCES.items():
        x001_paths[key] = common.fetch_url(
            url, cache_dir=cache_dir, filename=f"x001_{Path(url).name}", expected_sha256=sha
        )

    sphere_reg_path, sphere_reg_sha = fetch_osf_sphere_reg(cache_dir)

    fsa5_paths: dict[str, tuple[Path, str]] = {}
    for key, (url, sha) in FSA5_URLS.items():
        fsa5_paths[key] = common.fetch_url(
            url, cache_dir=cache_dir, filename=f"fsa5_{Path(url).name}", expected_sha256=sha
        )

    # Load native X001 lh.sphere.reg
    src_sphere_coords, _ = nib.freesurfer.io.read_geometry(str(sphere_reg_path))
    n_src = src_sphere_coords.shape[0]
    if n_src != 134_260:
        raise ValueError(f"Expected 134,260 native X001 vertices, got {n_src}")
    src_u = unit_sphere(src_sphere_coords)

    # Load canonical fsaverage5 surfaces
    white_gii = load_gifti(fsa5_paths["white"][0])
    white_coords = np.asarray(white_gii.darrays[0].data, dtype=np.float32)
    white_faces = np.asarray(white_gii.darrays[1].data, dtype=np.int32)

    sphere_gii = load_gifti(fsa5_paths["sphere"][0])
    dst_sphere_coords = np.asarray(sphere_gii.darrays[0].data, dtype=np.float32)
    dst_u = unit_sphere(dst_sphere_coords)

    infl_gii = load_gifti(fsa5_paths["inflated"][0])
    infl_coords = np.asarray(infl_gii.darrays[0].data, dtype=np.float32)
    infl_faces = np.asarray(infl_gii.darrays[1].data, dtype=np.int32)

    curv_gii = load_gifti(fsa5_paths["curv"][0])
    curv_vals = np.asarray(curv_gii.darrays[0].data, dtype=np.float32).ravel()

    area_gii = load_gifti(fsa5_paths["area"][0])
    area_vals = np.asarray(area_gii.darrays[0].data, dtype=np.float32).ravel()

    # Validate exact vertex and triangulation correspondence across all fsaverage5 files
    for name, arr in (
        ("white", white_coords),
        ("sphere", dst_sphere_coords),
        ("inflated", infl_coords),
        ("curv", curv_vals),
        ("area", area_vals),
    ):
        if arr.shape[0] != EXPECTED_FSA5_VERTS:
            raise ValueError(f"fsaverage5 {name} has {arr.shape[0]} vertices, expected {EXPECTED_FSA5_VERTS}")
    if white_faces.shape != infl_faces.shape or not np.array_equal(white_faces, infl_faces):
        raise ValueError("fsaverage5 white and inflated meshes have mismatched face triangulations")

    # Build spherical mappings:
    # 1. Nearest fsaverage5 vertex for each native vertex -> Voronoi area-preserving pooling for BOLD runs
    dst_tree = cKDTree(dst_u)
    _, src_to_dst = dst_tree.query(src_u, k=1)
    counts = np.bincount(src_to_dst, minlength=EXPECTED_FSA5_VERTS).astype(np.float64)

    # 2. Nearest native vertex for each fsaverage5 vertex -> fallback & exact label/Benson mapping
    src_tree = cKDTree(src_u)
    _, dst_to_src = src_tree.query(dst_u, k=1)

    def pool_timeseries(native_t_by_v: np.ndarray) -> np.ndarray:
        n_tr = native_t_by_v.shape[0]
        out = np.zeros((n_tr, EXPECTED_FSA5_VERTS), dtype=np.float64)
        empty = counts == 0
        for t in range(n_tr):
            sums = np.bincount(src_to_dst, weights=native_t_by_v[t].astype(np.float64), minlength=EXPECTED_FSA5_VERTS)
            with np.errstate(divide="ignore", invalid="ignore"):
                avg = np.where(counts > 0, sums / np.maximum(counts, 1.0), 0.0)
            if np.any(empty):
                avg[empty] = native_t_by_v[t, dst_to_src[empty]]
            out[t] = avg
        return out.astype(np.float32)

    bundle_dir = staging_root / "examples-wave2" / APP_ID / EXAMPLE_ID
    bundle_dir.mkdir(parents=True, exist_ok=True)

    # Resample runs 1 and 2
    for run_idx in (1, 2):
        gii = load_gifti(x001_paths[f"run{run_idx}"][0])
        mat = np.stack([np.asarray(da.data, dtype=np.float32) for da in gii.darrays], axis=0)
        if mat.shape[1] != n_src:
            raise ValueError(f"Run {run_idx} has {mat.shape[1]} vertices, expected {n_src}")
        pooled = pool_timeseries(mat)
        save_gifti_timeseries(bundle_dir / f"lh_uBars{run_idx}.gii", pooled)

    # Resample Benson template (polar, eccentricity, visual area) via nearest native vertex on sphere
    benson_gii = load_gifti(x001_paths["benson"][0])
    benson_src = np.stack([np.asarray(da.data, dtype=np.float32) for da in benson_gii.darrays], axis=0)
    benson_dst = benson_src[:, dst_to_src]
    save_gifti_timeseries(bundle_dir / "lh_benson.gii", benson_dst)

    # Map V123 ROI and V1 seed labels cleanly onto fsaverage5
    roi_src = parse_fs_label(x001_paths["roi"][0])
    seed_src = parse_fs_label(x001_paths["seed"][0])
    roi_dst_verts = [v for v in range(EXPECTED_FSA5_VERTS) if int(dst_to_src[v]) in roi_src]
    roi_dst_vals = {v: roi_src[int(dst_to_src[v])] for v in roi_dst_verts}
    seed_dst_verts = [v for v in roi_dst_verts if int(dst_to_src[v]) in seed_src]
    seed_dst_vals = {v: seed_src[int(dst_to_src[v])] for v in seed_dst_verts}

    if len(roi_dst_verts) < 100 or len(seed_dst_verts) < 50:
        raise RuntimeError(f"Resampled labels unexpectedly small: V123={len(roi_dst_verts)}, V1_seed={len(seed_dst_verts)}")

    write_fs_label(
        bundle_dir / "lh.V123.label",
        roi_dst_verts,
        white_coords,
        roi_dst_vals,
        "from SamSrf X001 V123 resampled to fsaverage5",
    )
    write_fs_label(
        bundle_dir / "lh.V1_seed.label",
        seed_dst_verts,
        white_coords,
        seed_dst_vals,
        "from SamSrf X001 Benson V1 seed resampled to fsaverage5",
    )

    # Write FreeSurfer surfaces and morphometry (10,242 vertices)
    write_fs_geometry(bundle_dir / "lh.white", white_coords, white_faces)
    write_fs_geometry(bundle_dir / "lh.inflated", infl_coords, infl_faces)
    write_fs_morph(bundle_dir / "lh.curv", curv_vals)
    write_fs_morph(bundle_dir / "lh.area", area_vals)

    # Copy aps_Bars.mat verbatim
    (bundle_dir / "aps_Bars.mat").write_bytes(x001_paths["aps"][0].read_bytes())

    files_spec = [
        {"role": "run", "name": "lh_uBars1.gii"},
        {"role": "run", "name": "lh_uBars2.gii"},
        {"role": "apertures", "name": "aps_Bars.mat"},
        {"role": "roi", "name": "lh.V123.label"},
        {"role": "seed", "name": "lh.V1_seed.label"},
        {"role": "template", "name": "lh_benson.gii"},
        {"role": "white", "name": "lh.white"},
        {"role": "inflated", "name": "lh.inflated"},
        {"role": "curv", "name": "lh.curv"},
        {"role": "area", "name": "lh.area"},
    ]

    suggested = {
        "id": EXAMPLE_ID,
        "label": "Sweeping bars, left hemisphere fsaverage5 (SamSrf X001, 2 runs)",
        "description": (
            f"Two whole-surface SamSrf X001 sweeping-bar runs (TR 1 s, 250 volumes each) "
            f"spherically resampled onto canonical FreeSurfer fsaverage5 (10,242 vertices) "
            f"with V1-V3 ROI ({len(roi_dst_verts)} vertices), V1 seed ({len(seed_dst_verts)} vertices), "
            f"Benson template, bar apertures, and fsaverage5 surfaces. Preserves split-half noise "
            f"ceiling and whole-surface global-signal correction for connective fields (~50x smaller "
            f"than native resolution). SamSrf X001 (OSF h92mr, CC-BY-4.0)."
        ),
        "expectedResult": (
            "Fast polar angle, eccentricity, pRF size, R², and split-half noise ceiling maps across "
            "V1-V3 for forward pRF, reverse-correlation pRF, and connective field analyses."
        ),
        "license": "CC-BY-4.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "roles": {
                "run": "runs",
                "white": "surfaces",
                "inflated": "surfaces",
                "curv": "surfaces",
                "area": "surfaces",
            }
        },
    }

    processing_notes = (
        f"Spherically resampled SamSrf X001 runs 1 and 2 (134,260 native vertices x 250 TRs each) "
        f"from X001/surf/lh.sphere.reg onto canonical FreeSurfer fsaverage5 (10,242 vertices) "
        f"using Voronoi area-preserving spherical pooling (mean {n_src/EXPECTED_FSA5_VERTS:.1f} "
        f"native vertices per fsaverage5 vertex). Mapped lh_benson.gii, lh.V123.label "
        f"({len(roi_dst_verts)} vertices), and lh.V1_seed.label ({len(seed_dst_verts)} vertices) "
        f"via nearest native spherical vertex, exported canonical fsaverage5 lh.white, lh.inflated, "
        f"lh.curv, and lh.area in FreeSurfer binary formats, and kept aps_Bars.mat verbatim."
    )

    upstream_sources = [
        {
            "name": f"SamSrf X001 {Path(X001_SOURCES[k][0]).name}",
            "url": X001_SOURCES[k][0],
            "sha256": x001_paths[k][1],
            "license": "CC-BY-4.0",
        }
        for k in X001_SOURCES
    ] + [
        {
            "name": "SamSrf X001 X001/surf/lh.sphere.reg (OSF h92mr Example_Dataset.zip member)",
            "url": OSF_ZIP_URL,
            "byteRange": [OSF_SPHERE_REG_OFFSET, OSF_SPHERE_REG_OFFSET + 256 + OSF_SPHERE_REG_CSIZE],
            "sha256": sphere_reg_sha,
            "license": "CC-BY-4.0",
        }
    ] + [
        {
            "name": f"fsaverage5 {k} ({Path(u).name})",
            "url": u,
            "sha256": fsa5_paths[k][1],
            "license": "BSD-3-Clause" if "nilearn" in u else "FreeSurfer (TemplateFlow)",
        }
        for k, (u, _sha) in FSA5_URLS.items()
    ]

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=EXAMPLE_ID,
        title="SamSrf X001 sweeping bars resampled onto fsaverage5 (2 runs, 10,242 vertices)",
        license_spdx="CC-BY-4.0",
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=(
            "Schwarzkopf DS. SamSrf X example retinotopy dataset X001 (OSF h92mr, CC-BY-4.0). "
            "fsaverage5 template surfaces: Fischl B et al., Human Brain Mapping 8(4):272-284 (1999) "
            "via TemplateFlow tpl-fsaverage and Nilearn (BSD-3-Clause)."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=REPLACES_BYTES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(
        f"[OK] {APP_ID}/{EXAMPLE_ID}: {common.format_bytes(prov['totalBytes'])} "
        f"(V123={len(roi_dst_verts)} verts, V1_seed={len(seed_dst_verts)} verts)"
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
