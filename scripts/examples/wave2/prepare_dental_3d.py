#!/usr/bin/env python3
"""Prepare Wave 2 Tier B 3D dental CBCT, CT, PA-DRR, and intraoral scan example bundles.

Covers 15 dental apps (16 staged bundles — dental-airway ships both maxillary sinus & OSA pharynx):
  1. cbct-ceph: TotalSegmentator v2.0.1 s1138 Frankfort-leveled full-head CT (1.5 mm, CC-BY-4.0)
  2. ceph-3d: TotalSegmentator v2.0.1 s1138 full-head CT + all 20 verified 3D landmarks (CC-BY-4.0)
  3. pa-ceph: Orthogonal 2.0 px/mm PA frontal DRR from s1138 full-head CT + all 19 landmarks (CC-BY-4.0)
  4. cbct-panorama: DentVoxel v4 Case 1 bilateral full-arch CBCT (0.6 mm) + 8-point arch spline (CC-BY-4.0)
  5. tooth-segmentation: DentVoxel v4 Case 1 complete 16-tooth lower arch crop (0.6 mm, FDI 41-48 & 31-38, CC-BY-4.0)
  6. implant-planner: DentVoxel v4 Case 29 missing FDI #46 edentulous ridge + mandibular canal (0.3 mm, CC-BY-4.0)
  7. canal-tracer: DentVoxel v4 Case 1 left mandibular canal (0.5 mm) + M2 root apex clearance (CC-BY-4.0)
  8a. dental-airway (sinus): DentVoxel v4 Case 37 left maxillary sinus offline mirror (0.3 mm, CC-BY-4.0)
  8b. dental-airway (pharynx): TotalSegmentator v2.0.1 s1138 closed-mouth pharyngeal airway OSA crop (1.25 mm, CC-BY-4.0)
  9. third-molar: DentVoxel v4 Case 1 impacted FDI #38 offline mirror (0.3 mm, CC-BY-4.0)
  10. tmj-space: DentVoxel v4 Case 3 bilateral TMJ crop (0.6 mm, all 12/12 joint spaces resolved, CC-BY-4.0)
  11. periapical-cbct: Agrawal Zenodo 16738223 Case 1 Pre-op (2024-01-01) + 11-month Post-op (2024-11-27) paired longitudinal CBCT (0.3 mm, CC-BY-4.0)
  12. cbct-ios-fuse: Xiang Li v3 Case 021 paired mandible CBCT (0.35 mm) + decimated lower IOS STL (CC-BY-4.0)
  13. prep-checker: He et al. Figshare 34067511.v1 G1-R-1-A FDI #36 manifold-cleaned outward-wound binary STL (CC-BY-4.0)
  14. arch-analysis: Xiang Li v3 Case 021 paired permanent upper + lower RAS IOS STLs + all 24 tooth landmarks (CC-BY-4.0)
  15. ios-superimpose: He et al. Figshare 34067511.v1 intact (G1-R-1-S) vs prepared (G1-R-1-A) molar #36 pair (<15 um RMS, CC-BY-4.0)
"""

from __future__ import annotations

import argparse
import io
import json
import math
import struct
import sys
import zlib
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
import pydicom
import scipy.ndimage as ndi
import trimesh
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.examples.wave2.common import (
    default_cache_root,
    default_staging_root,
    fetch_url,
    format_bytes,
    save_nifti_deterministic,
    sha256_bytes,
    sha256_file,
    verify_bundle,
    write_bundle_metadata,
)

# ---------------------------------------------------------------------------
# Pinned immutable upstream URLs, ZIP byte ranges, and verified member SHA-256s
# ---------------------------------------------------------------------------

TOTALSEG_URL = "https://zenodo.org/api/records/10047292/files/Totalsegmentator_dataset_v201.zip/content"
TOTALSEG_DOI = "https://doi.org/10.5281/zenodo.10047292"
TOTALSEG_S1138_CT = {
    "member": "s1138/ct.nii.gz",
    "cm": 8,
    "csz": 11980115,
    "usz": 11976538,
    "loff": 16868698059,
    "sha256": "453213d6f3c74e111be2192f3e74fbd6694b8a8ec3bfe60871c0607ea1fcc1bf",
    "cache_name": "totalseg_s1138_ct.nii.gz",
    "legacy_screen": "ts_s1138_ct.nii.gz",
}
TOTALSEG_S1138_SKULL = {
    "member": "s1138/segmentations/skull.nii.gz",
    "cm": 8,
    "csz": 101832,
    "usz": 130889,
    "loff": 16880946469,
    "sha256": "0a19affb7eb598bc5896adf30fb6f0a193b7ade9e32bd44cdd78830ee84986b8",
    "cache_name": "totalseg_s1138_skull.nii.gz",
    "legacy_screen": "ts_s1138_skull.nii.gz",
}

DENTVOXEL_URL = "https://ndownloader.figshare.com/files/71291560"
DENTVOXEL_DOI = "https://doi.org/10.6084/m9.figshare.31239889.v4"
DENTVOXEL_CASES = {
    "0001": {
        "member": "DentVoxel_Dataset/image/img0001.nii.gz",
        "cm": 8,
        "csz": 87928432,
        "usz": 88260918,
        "loff": 6088810662,
        "sha256": "bfa4fa7620532fecfc613b4a5679f7acf2104b53e773f66f77a705277352db41",
        "cache_name": "dentvoxel_img0001.nii.gz",
        "legacy_screen": "dv_image0001.nii.gz",
    },
    "0003": {
        "member": "DentVoxel_Dataset/image/img0003.nii.gz",
        "cm": 8,
        "csz": 89117446,
        "usz": 89483286,
        "loff": 5047233293,
        "sha256": "de3cf4c777f89599ba8fb53469bb7c3fe554437a88b7d4352d02981023cb8ac6",
        "cache_name": "dentvoxel_img0003.nii.gz",
        "legacy_screen": "dv_image0003.nii.gz",
    },
    "0029": {
        "member": "DentVoxel_Dataset/image/img0029.nii.gz",
        "cm": 8,
        "csz": 87516217,
        "usz": 87841550,
        "loff": 5919728830,
        "sha256": "41772501982c152e32ff7821bfd7b48f4765770b390d612156db846101681d79",
        "cache_name": "dentvoxel_img0029.nii.gz",
        "legacy_screen": "dv_image0029.nii.gz",
    },
    "0037": {
        "member": "DentVoxel_Dataset/image/img0037.nii.gz",
        "cm": 8,
        "csz": 87561747,
        "usz": 87889789,
        "loff": 5742873086,
        "sha256": "cb14727888304f323071da79eb3bdf24e006b25c885f80b7a9a685530be9eec1",
        "cache_name": "dentvoxel_img0037.nii.gz",
        "legacy_screen": "dv_image0037.nii.gz",
    },
}

AGRAWAL_PRE_URL = "https://zenodo.org/api/records/16738223/files/Case%201%20Pre-operative%20CBCT%20DICOM.zip/content"
AGRAWAL_POST_URL = "https://zenodo.org/api/records/16738223/files/Case%201%20Post-operative%20CBCT.zip/content"
AGRAWAL_DOI = "https://doi.org/10.5281/zenodo.16738223"
AGRAWAL_PRE_RANGE = (3402905, 3402905 + 5547367 - 1)
AGRAWAL_PRE_SHA = "d71b867127961d2e7bea160f02bf6635f03d8e1deae1edf766a7c024654c9280"
AGRAWAL_POST_RANGE = (55752733, 159338784 - 1)
AGRAWAL_POST_SHA = "4c904e6d43ea4f93da6af046d23d78d023111fa25fa33be494d837fee3c8c2aa"

XIANGLI_URL = "https://ndownloader.figshare.com/files/49083148"
XIANGLI_DOI = "https://doi.org/10.6084/m9.figshare.26965903.v3"
XIANGLI_CBCT_RANGE = (135, 135 + 190992863 - 1)
XIANGLI_CBCT_SHA = "df1b3dc7519633aa6cd63c745cab506a2432e21c60ea5d8231b5057e01615aca"
XIANGLI_LOWER_STL = {
    "member": "021/021_ios/021_LowerJawScan.stl",
    "cm": 8,
    "csz": 4450516,
    "usz": 9830784,
    "loff": 190993040,
    "sha256": "5bd4ee20e0173b946bcb9974392e3d8fdf1815f731d05aced02492fb2b111610",
    "cache_name": "xiangli_021_LowerJawScan.stl",
    "legacy_screen": "021_LowerJawScan.stl",
}
XIANGLI_UPPER_STL = {
    "member": "021/021_ios/021_UpperJawScan.stl",
    "cm": 8,
    "csz": 4692730,
    "usz": 10394934,
    "loff": 201235342,
    "sha256": "32a92b82e9563e279b58c4198c0b8ac4c63dfb64dcea142cfcf62d26f9baf3a9",
    "cache_name": "xiangli_021_UpperJawScan.stl",
    "legacy_screen": "021_UpperJawScan.stl",
}

HE_PREP_URL = "https://ndownloader.figshare.com/files/69648822"
HE_RAW_URL = "https://ndownloader.figshare.com/files/69648609"
HE_DOI = "https://doi.org/10.6084/m9.figshare.34067511.v1"
HE_PREP36 = {
    "member": "g1-r1-prep-36.stl",
    "cm": 8,
    "csz": 1012978,
    "usz": 4203098,
    "loff": 0,  # Exact payload starts at offset 71 in publisherExample.js
    "payload_offset": 71,
    "sha256": "d791f4bc63e6153fe4dc87bdb5b704488672406f194e79a74ad14baaa7349aa7",
    "cache_name": "he_g1_r1_prep36.stl",
    "legacy_screen": "he_g1_r1_prep36.stl",
}
HE_G1_R1_S = {
    "member": "01_Raw_Scans/Main_Specimens/G1/G1-R-1-S.stl",
    "cm": 8,
    "csz": 1988907,
    "usz": 4391084,
    "loff": 2393957,
    "sha256": "ca9c573a1daf1daa9886fa92fb32763bad84f59c6c568c689ee49079e040b28b",
    "cache_name": "he_G1-R-1-S.stl",
    "legacy_screen": "he_G1-R-1-S.stl",
}
HE_G1_R1_A = {
    "member": "01_Raw_Scans/Main_Specimens/G1/G1-R-1-A.stl",
    "cm": 8,
    "csz": 1869728,
    "usz": 4135184,
    "loff": 0,
    "sha256": "938560655dc15efe213f783b99c45a6c701125c9b394af77f5b3859d26b1172a",
    "cache_name": "he_G1-R-1-A.stl",
    "legacy_screen": "he_G1-R-1-A.stl",
}


# ---------------------------------------------------------------------------
# Generic ZIP byte-range extraction & mesh helpers
# ---------------------------------------------------------------------------

def fetch_zip_member(url: str, spec: dict[str, Any]) -> tuple[Path, str]:
    """Return (local_member_path, verified_sha256) by reusing verified cache or HTTP Range fetch."""
    cache_root = default_cache_root()
    dl_dir = cache_root / "downloads"
    dl_dir.mkdir(parents=True, exist_ok=True)
    target = dl_dir / spec["cache_name"]
    expected = spec["sha256"]

    # Check primary downloads cache and legacy screening cache first
    candidates = [target]
    if spec.get("legacy_screen"):
        candidates.append(cache_root / "track1_screen" / spec["legacy_screen"])
    for cand in candidates:
        if cand.is_file() and cand.stat().st_size == spec["usz"]:
            digest = sha256_file(cand)
            if digest == expected:
                return cand, digest

    # Otherwise perform pinned HTTP Range download of the ZIP record
    if "payload_offset" in spec:
        start = spec["payload_offset"]
        end = start + spec["csz"] - 1
        raw_path, _ = fetch_url(url, filename=f"{spec['cache_name']}.deflate", byte_range=(start, end))
        comp = raw_path.read_bytes()
    else:
        loff = spec["loff"]
        csz = spec["csz"]
        # Fetch Local File Header + extra margin + compressed payload
        header_pad = 30 + len(spec["member"].encode("utf-8")) + 256
        raw_path, _ = fetch_url(url, filename=f"{spec['cache_name']}.ziprec", byte_range=(loff, loff + header_pad + csz - 1))
        buf = raw_path.read_bytes()
        if struct.unpack_from("<I", buf, 0)[0] != 0x04034B50:
            raise ValueError(f"Bad ZIP local file header at offset {loff} for {spec['member']}")
        fn_len, ex_len = struct.unpack_from("<HH", buf, 26)
        dstart = 30 + fn_len + ex_len
        comp = buf[dstart : dstart + csz]

    data = zlib.decompress(comp, -15) if spec["cm"] == 8 else comp
    if len(data) != spec["usz"]:
        raise ValueError(f"Decompressed size mismatch for {spec['member']}: {len(data)} vs {spec['usz']}")
    digest = sha256_bytes(data)
    if digest != expected:
        raise ValueError(f"SHA-256 mismatch for {spec['member']}: expected {expected}, got {digest}")
    target.write_bytes(data)
    return target, digest


def clean_manifold_outward_mesh(mesh: trimesh.Trimesh, eps: float = 1e-4) -> trimesh.Trimesh:
    """Repair non-manifold edges, weld at 1e-4 mm (matching dental-core/mesh3d.js), and unify outward winding."""
    verts = mesh.vertices.astype(np.float64)
    faces = mesh.faces.astype(np.int64)
    keys = np.round(verts / eps).astype(np.int64)
    _, uniq_idx, inv = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    verts = verts[uniq_idx]
    faces = inv[faces]
    valid = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 0] != faces[:, 2])
    faces = faces[valid]
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    areas = 0.5 * np.linalg.norm(np.cross(v1 - v0, v2 - v0), axis=1)
    faces = faces[areas > 1e-8]
    sorted_f = np.sort(faces, axis=1)
    _, ufi = np.unique(sorted_f, axis=0, return_index=True)
    faces = faces[np.sort(ufi)]

    # Drop non-manifold edges (>2 incident triangles), keeping the 2 largest-area faces per edge
    for _ in range(5):
        v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
        areas = 0.5 * np.linalg.norm(np.cross(v1 - v0, v2 - v0), axis=1)
        edge_to_faces: dict[tuple[int, int], list[int]] = {}
        for fi, (a, b, c) in enumerate(faces):
            for u, v in ((int(a), int(b)), (int(b), int(c)), (int(c), int(a))):
                ek = (u, v) if u < v else (v, u)
                edge_to_faces.setdefault(ek, []).append(fi)
        bad_faces: set[int] = set()
        for flist in edge_to_faces.values():
            if len(flist) > 2:
                flist_s = sorted(flist, key=lambda idx: float(areas[idx]), reverse=True)
                bad_faces.update(flist_s[2:])
        if not bad_faces:
            break
        keep = np.array([i for i in range(len(faces)) if i not in bad_faces], dtype=np.int64)
        faces = faces[keep]

    # Keep largest edge-connected component and unify winding consistently via BFS
    edge_to_dir: dict[tuple[int, int], list[tuple[int, int, int]]] = {}
    for fi, (a, b, c) in enumerate(faces):
        for u, v in ((int(a), int(b)), (int(b), int(c)), (int(c), int(a))):
            ek = (u, v) if u < v else (v, u)
            edge_to_dir.setdefault(ek, []).append((fi, u, v))
    adj: list[list[tuple[int, bool]]] = [[] for _ in range(len(faces))]
    for flist in edge_to_dir.values():
        if len(flist) == 2:
            (f1, u1, v1), (f2, u2, v2) = flist
            same_dir = (u1 == u2 and v1 == v2)
            adj[f1].append((f2, same_dir))
            adj[f2].append((f1, same_dir))

    visited = np.zeros(len(faces), dtype=bool)
    best_comp: list[int] = []
    best_flips: dict[int, bool] = {}
    for start in range(len(faces)):
        if visited[start]:
            continue
        comp: list[int] = []
        flip_map = {start: False}
        stack = [start]
        visited[start] = True
        while stack:
            cur = stack.pop()
            comp.append(cur)
            cur_flip = flip_map[cur]
            for nxt, same_dir in adj[cur]:
                if not visited[nxt]:
                    visited[nxt] = True
                    flip_map[nxt] = (not cur_flip) if same_dir else cur_flip
                    stack.append(nxt)
        if len(comp) > len(best_comp):
            best_comp = comp
            best_flips = flip_map

    new_faces = faces[best_comp].copy()
    for i, old_fi in enumerate(best_comp):
        if best_flips[old_fi]:
            new_faces[i, 1], new_faces[i, 2] = new_faces[i, 2], new_faces[i, 1]

    v0, v1, v2 = verts[new_faces[:, 0]], verts[new_faces[:, 1]], verts[new_faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    fcent = (v0 + v1 + v2) / 3.0
    mcent = verts[np.unique(new_faces)].mean(axis=0)
    if float(np.sum(np.einsum("ij,ij->i", fn, fcent - mcent))) < 0:
        new_faces = new_faces[:, [0, 2, 1]]

    out = trimesh.Trimesh(vertices=verts.astype(np.float32), faces=new_faces, process=False)
    out.remove_unreferenced_vertices()
    return out


def decimate_voxel_cluster(mesh: trimesh.Trimesh, voxel_size: float) -> trimesh.Trimesh:
    """Deterministic pure-NumPy voxel-clustering decimation with manifold cleanup."""
    verts = mesh.vertices.astype(np.float64)
    faces = mesh.faces.astype(np.int64)
    vkeys = np.floor(verts / voxel_size).astype(np.int64)
    uniq, inv = np.unique(vkeys, axis=0, return_inverse=True)
    n_new = len(uniq)
    sums = np.zeros((n_new, 3), dtype=np.float64)
    cnts = np.zeros(n_new, dtype=np.int64)
    np.add.at(sums, inv, verts)
    np.add.at(cnts, inv, 1)
    new_verts = (sums / cnts[:, None]).astype(np.float32)
    new_faces = inv[faces]
    valid = (new_faces[:, 0] != new_faces[:, 1]) & (new_faces[:, 1] != new_faces[:, 2]) & (new_faces[:, 0] != new_faces[:, 2])
    new_faces = new_faces[valid]
    out = trimesh.Trimesh(vertices=new_verts, faces=new_faces, process=False)
    return clean_manifold_outward_mesh(out)


def write_binary_stl_deterministic(mesh: trimesh.Trimesh, path: Path) -> tuple[int, str]:
    """Write deterministic binary STL with zeroed 80-byte scrubbed header."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tris = mesh.triangles.astype(np.float32)
    v0, v1, v2 = tris[:, 0], tris[:, 1], tris[:, 2]
    normals = np.cross(v1 - v0, v2 - v0)
    norms = np.linalg.norm(normals, axis=1, keepdims=True)
    normals = np.divide(normals, norms, out=np.zeros_like(normals), where=norms > 1e-12).astype(np.float32)
    n = len(tris)
    dtype = np.dtype([("n", "<f4", 3), ("v0", "<f4", 3), ("v1", "<f4", 3), ("v2", "<f4", 3), ("attr", "<u2")])
    rec = np.zeros(n, dtype=dtype)
    rec["n"] = normals
    rec["v0"] = v0
    rec["v1"] = v1
    rec["v2"] = v2
    buf = bytearray(84)
    struct.pack_into("<I", buf, 80, n)
    buf.extend(rec.tobytes())
    raw = bytes(buf)
    path.write_bytes(raw)
    return len(raw), sha256_bytes(raw)


def extract_dentvoxel_ras_crop(
    case_path: Path,
    bounds: tuple[int, int, int, int, int, int],
    *,
    step: int = 1,
    target_spacing_mm: float | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Extract canonical RAS int16 subvolume from DentVoxel v4 (LPS spacing [-0.3, -0.3, +0.3])."""
    arr = np.asarray(nib.load(str(case_path)).dataobj)
    x0, x1, y0, y1, z0, z1 = bounds
    sub_ras = arr[x0:x1, y0:y1, z0:z1][::-1, ::-1, :]
    orig_native = np.array(
        [66.0 + (x1 - 1) * (-0.3), 66.0 + (y1 - 1) * (-0.3), -51.6 + z0 * 0.3],
        dtype=np.float64,
    )
    if target_spacing_mm is not None:
        sp = float(target_spacing_mm)
        ratio = sp / 0.3
        out_sh = tuple(round(s / ratio) for s in sub_ras.shape)
        offset = 0.5 * (ratio - 1.0)
        res = ndi.affine_transform(
            sub_ras.astype(np.float32),
            matrix=np.diag([ratio, ratio, ratio]),
            offset=[offset, offset, offset],
            output_shape=out_sh,
            order=1,
            mode="nearest",
        )
        out_i16 = np.clip(np.rint(res), -32768, 32767).astype(np.int16)
        aff = np.diag([sp, sp, sp, 1.0])
        aff[:3, 3] = orig_native + 0.5 * (sp - 0.3)
        return out_i16, aff

    if step > 1:
        nx = (sub_ras.shape[0] // step) * step
        ny = (sub_ras.shape[1] // step) * step
        nz = (sub_ras.shape[2] // step) * step
        sub_ras = (
            sub_ras[:nx, :ny, :nz]
            .reshape(nx // step, step, ny // step, step, nz // step, step)
            .mean(axis=(1, 3, 5))
        )
    out_i16 = np.clip(np.rint(sub_ras), -32768, 32767).astype(np.int16)
    sp = 0.3 * step
    orig = [
        66.0 + (x1 - step + (step - 1) / 2.0) * (-0.3),
        66.0 + (y1 - step + (step - 1) / 2.0) * (-0.3),
        -51.6 + (z0 + (step - 1) / 2.0) * 0.3,
    ]
    aff = np.diag([sp, sp, sp, 1.0])
    aff[:3, 3] = orig
    return out_i16, aff


# ---------------------------------------------------------------------------
# Shared TotalSegmentator s1138 Frankfort-leveled full-head CT builder
# ---------------------------------------------------------------------------

_S1138_CACHE: dict[str, Any] = {}


def build_s1138_leveled_volumes() -> dict[str, Any]:
    """Build Frankfort-leveled, midsagittal-centered (X=0) s1138 CT at 1.5 mm and 1.25 mm."""
    if _S1138_CACHE:
        return _S1138_CACHE

    ct_path, ct_sha = fetch_zip_member(TOTALSEG_URL, TOTALSEG_S1138_CT)
    sk_path, sk_sha = fetch_zip_member(TOTALSEG_URL, TOTALSEG_S1138_SKULL)

    img_ct = nib.as_closest_canonical(nib.load(str(ct_path)))
    data_ct = img_ct.get_fdata(dtype=np.float32)
    aff_ct = img_ct.affine.copy()
    sk_mask = nib.as_closest_canonical(nib.load(str(sk_path))).get_fdata() > 0.5
    sk_ras = (aff_ct[:3, :3] @ np.argwhere(sk_mask).T).T + aff_ct[:3, 3]
    c_ras = sk_ras.mean(axis=0)
    aff_c = aff_ct.copy()
    aff_c[:3, 3] -= c_ras

    # Initial anatomical Frankfort Horizontal frame (PoR, PoL, OrR, OrL, S, N)
    PoR_0 = np.array([56.0, -4.0, -34.0])
    PoL_0 = np.array([-50.0, -12.0, -43.0])
    OrR_0 = np.array([36.0, 64.0, -34.0])
    OrL_0 = np.array([-32.0, 62.0, -36.0])
    S_0 = np.array([0.0, 14.0, -14.0])
    N_0 = np.array([0.0, 86.0, -4.0])
    po_mid0 = 0.5 * (PoR_0 + PoL_0)
    or_mid0 = 0.5 * (OrR_0 + OrL_0)
    eS0 = np.cross(PoR_0 - PoL_0, or_mid0 - po_mid0)
    eS0 /= np.linalg.norm(eS0)
    if np.dot(eS0, N_0 - or_mid0) < 0:
        eS0 = -eS0
    sn0 = N_0 - S_0
    sn0 -= np.dot(sn0, eS0) * eS0
    eA0 = sn0 / np.linalg.norm(sn0)
    eR0 = np.cross(eA0, eS0)
    eR0 /= np.linalg.norm(eR0)
    R0 = np.vstack([eR0, eA0, eS0])

    # Fine-refined Frankfort & midsagittal leveling (det(R) = +1, zero roll/yaw, X=0 on N/S/ANS/Me)
    to_c = lambda p: R0.T @ np.asarray(p, dtype=np.float64)
    PoR_c = to_c([51.0, -8.0, -37.0])
    PoL_c = to_c([-51.0, -10.0, -39.0])
    OrR_c = to_c([32.0, 64.0, -36.5])
    OrL_c = to_c([-34.0, 62.0, -38.5])
    S_c = to_c([-1.5, 11.0, -14.0])
    N_c = to_c([-1.0, 86.0, -6.0])

    po_m = 0.5 * (PoR_c + PoL_c)
    or_m = 0.5 * (OrR_c + OrL_c)
    v_fh = or_m - po_m
    v_lr = (PoR_c - PoL_c) + 0.5 * (OrR_c - OrL_c)
    eS = np.cross(v_lr, v_fh)
    eS /= np.linalg.norm(eS)
    if np.dot(eS, N_c - or_m) < 0:
        eS = -eS
    sn = N_c - S_c
    sn_p = sn - np.dot(sn, eS) * eS
    eA = sn_p / np.linalg.norm(sn_p)
    eR = np.cross(eA, eS)
    eR /= np.linalg.norm(eR)
    R = np.vstack([eR, eA, eS])
    assert abs(np.linalg.det(R) - 1.0) < 1e-6, f"Non-proper rotation det={np.linalg.det(R)}"

    x_shift = float(0.5 * (R[0] @ N_c + R[0] @ S_c))
    origin_shift_lvl = np.array([x_shift, 0.0, 0.0])

    sk_lvl = (R @ (sk_ras - c_ras).T).T - origin_shift_lvl
    x0 = math.floor(sk_lvl[:, 0].min() - 16)
    x1 = math.ceil(sk_lvl[:, 0].max() + 16)
    y0 = math.floor(sk_lvl[:, 1].min() - 14)
    y1 = math.ceil(sk_lvl[:, 1].max() + 24)
    z0 = math.floor(sk_lvl[:, 2].min() - 10)
    z1 = math.ceil(sk_lvl[:, 2].max() + 12)

    T_lvl_to_c = np.eye(4)
    T_lvl_to_c[:3, :3] = R.T
    T_lvl_to_c[:3, 3] = R.T @ origin_shift_lvl

    def resample_at(sp: float) -> tuple[np.ndarray, np.ndarray]:
        nx = math.ceil((x1 - x0) / sp) + 1
        ny = math.ceil((y1 - y0) / sp) + 1
        nz = math.ceil((z1 - z0) / sp) + 1
        out_aff = np.diag([sp, sp, sp, 1.0])
        out_aff[:3, 3] = [x0, y0, z0]
        M = np.linalg.inv(aff_c) @ T_lvl_to_c @ out_aff
        vol = ndi.affine_transform(
            data_ct,
            matrix=M[:3, :3],
            offset=M[:3, 3],
            output_shape=(nx, ny, nz),
            order=1,
            mode="constant",
            cval=-1024.0,
        )
        return np.clip(np.rint(vol), -1024, 3071).astype(np.int16), out_aff

    vol_1p5, aff_1p5 = resample_at(1.5)
    vol_1p25, aff_1p25 = resample_at(1.25)

    _S1138_CACHE.update(
        {
            "ct_sha": ct_sha,
            "sk_sha": sk_sha,
            "vol_1p5": vol_1p5,
            "aff_1p5": aff_1p5,
            "vol_1p25": vol_1p25,
            "aff_1p25": aff_1p25,
        }
    )
    return _S1138_CACHE


TOTALSEG_CITATION = (
    "Wasserthal J, Breit HC, Meyer MT, Pradella M, Hinck D, Sauter AW, Heye T, Boll DT, Cyriac J, "
    "Yang S, Bach M, Segeroth M. TotalSegmentator: Robust Segmentation of 104 Anatomic Structures in CT Images. "
    "Radiology: Artificial Intelligence. 2023;5(5):e230024. Dataset v2.0.1 (case s1138), CC-BY-4.0, "
    "https://doi.org/10.5281/zenodo.10047292."
)

DENTVOXEL_CITATION = (
    "Zhou Y, Xu Y, Tarce MA. DentVoxel v4: A multi-task dental CBCT segmentation dataset. "
    "Figshare, CC-BY-4.0, https://doi.org/10.6084/m9.figshare.31239889.v4."
)

XIANGLI_CITATION = (
    "Li X. 3D multimodal dental dataset based on CBCT and oral scan, v3 (case 021). "
    "Figshare, CC-BY-4.0, https://doi.org/10.6084/m9.figshare.26965903.v3."
)

HE_CITATION = (
    "He Q et al. Robotic dental crown preparation 3D optical scan dataset (specimen G1-R-1, FDI 36). "
    "Figshare v1, CC-BY-4.0, https://doi.org/10.6084/m9.figshare.34067511.v1."
)

AGRAWAL_CITATION = (
    "Agrawal D. Dens invaginatus endodontic CBCT dataset (Case 1 pre-operative and 11-month post-operative follow-up). "
    "Zenodo, CC-BY-4.0, https://doi.org/10.5281/zenodo.16738223."
)


# ---------------------------------------------------------------------------
# Individual app bundle builders
# ---------------------------------------------------------------------------

def prepare_cbct_ceph(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "cbct-ceph", "totalseg-head-ct"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    s = build_s1138_leveled_volumes()
    fname = "totalseg-s1138-head.nii.gz"
    save_nifti_deterministic(bdir / fname, s["vol_1p5"], s["aff_1p5"], dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Full-head clinical CT · intact cranium, mandible & soft tissue (TotalSegmentator)",
        "description": (
            "TotalSegmentator v2.0.1 case s1138 (CC BY 4.0, Zenodo 10047292), Frankfort-leveled and centered at 1.5 mm "
            "isotropic resolution in calibrated Hounsfield Units. Contains intact cranium, mandible, dentition in occlusion "
            "without streak artifact, and soft-tissue nasal/lip/chin profile."
        ),
        "expectedResult": (
            "Synthesizes a calibrated perspective lateral cephalogram showing cranial base, maxilla, intact mandible, "
            "dentition, and soft-tissue profile in <1 s offline."
        ),
        "source": TOTALSEG_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "view": "lateral-right",
                "geometry": "perspective",
                "mode": "ray-sum",
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Full-head clinical CT (TotalSegmentator s1138)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "s1138/ct.nii.gz", "url": TOTALSEG_URL, "doi": TOTALSEG_DOI, "sha256": s["ct_sha"]},
            {"name": "s1138/segmentations/skull.nii.gz", "url": TOTALSEG_URL, "doi": TOTALSEG_DOI, "sha256": s["sk_sha"]},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(s["vol_1p5"].shape), "spacingMm": [1.5, 1.5, 1.5]}],
        processing_notes=(
            "Extracted s1138/ct.nii.gz from TotalSegmentator v2.0.1 (CC-BY-4.0), applied a proper 3D rigid rotation "
            "(det(R)=+1) leveling Frankfort Horizontal and centering midsagittal X=0, cropped to the head bounding box "
            "preserving full soft-tissue profile, and saved at native 1.5 mm isotropic int16 HU with scrubbed headers."
        ),
        citation=TOTALSEG_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=5474352,
    )


def prepare_ceph_3d(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "ceph-3d", "totalseg-head-ct"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    s = build_s1138_leveled_volumes()
    fname = "totalseg-s1138-head.nii.gz"
    save_nifti_deterministic(bdir / fname, s["vol_1p5"], s["aff_1p5"], dtype=np.int16)

    landmarks_3d = {
        "S": [0.0, 10.5, -14.5],
        "N": [0.0, 81.5, -7.5],
        "Ba": [0.0, -15.5, -54.0],
        "PoR": [52.0, -8.0, -37.5],
        "PoL": [-50.0, -9.0, -37.5],
        "OrR": [33.5, 64.0, -37.5],
        "OrL": [-32.5, 63.0, -37.5],
        "ANS": [0.0, 80.5, -67.5],
        "PNS": [0.0, 28.0, -64.5],
        "A": [0.0, 73.5, -75.0],
        "B": [0.0, 62.5, -112.0],
        "Pg": [0.0, 58.0, -130.0],
        "Me": [0.0, 52.0, -141.0],
        "CoR": [50.5, 2.0, -41.0],
        "CoL": [-49.5, 0.0, -41.0],
        "GoR": [44.0, 9.0, -108.0],
        "GoL": [-43.0, 7.0, -108.0],
        "U6R": [27.0, 44.0, -91.0],
        "U6L": [-27.0, 42.0, -91.0],
        "U1": [0.0, 74.5, -96.5],
    }

    suggested = {
        "id": example_id,
        "label": "Full-head clinical CT · all 20 cranial, mandibular & dental landmarks (TotalSegmentator)",
        "description": (
            "TotalSegmentator v2.0.1 case s1138 (CC BY 4.0, Zenodo 10047292), Frankfort-leveled at 1.5 mm isotropic "
            "in canonical RAS coordinates with editable starting guides for all 20 3D cephalometric landmarks."
        ),
        "expectedResult": (
            "Computes complete Swennen (2006) 3D cephalometry: SNA (~77.6°), SNB (~74.1°), ANB (~3.6°), SN-FH (~5.6°), "
            "FMA (~36.9°), bilateral ramal/mandibular lengths, bicondylar/bigonial/intermolar widths, and occlusal/gonial cants."
        ),
        "source": TOTALSEG_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "cbct", "name": fname}],
        "automation": {
            "parameters": {
                "landmarksJson": json.dumps(landmarks_3d, separators=(",", ":")),
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Full-head clinical CT with 20 3D landmarks (TotalSegmentator s1138)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "s1138/ct.nii.gz", "url": TOTALSEG_URL, "doi": TOTALSEG_DOI, "sha256": s["ct_sha"]},
            {"name": "s1138/segmentations/skull.nii.gz", "url": TOTALSEG_URL, "doi": TOTALSEG_DOI, "sha256": s["sk_sha"]},
        ],
        files_spec=[{"role": "cbct", "name": fname, "format": "nifti-gz", "shape": list(s["vol_1p5"].shape), "spacingMm": [1.5, 1.5, 1.5]}],
        processing_notes=(
            "Extracted s1138/ct.nii.gz from TotalSegmentator v2.0.1 (CC-BY-4.0), applied proper 3D Frankfort Horizontal "
            "leveling and midsagittal centering at native 1.5 mm isotropic HU, and verified all 20 3D RAS landmarks "
            "visually on orthogonal CT slices and against ceph-3d's Swennen analysis engine."
        ),
        citation=TOTALSEG_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=5474352,
    )


def prepare_pa_ceph(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "pa-ceph", "totalseg-head-pa-drr"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    bdir.mkdir(parents=True, exist_ok=True)
    s = build_s1138_leveled_volumes()
    vol = s["vol_1p25"]
    aff = s["aff_1p25"]
    sp = float(aff[0, 0])
    x0, _, z0 = [float(v) for v in aff[:3, 3]]
    nx, _, nz = vol.shape
    x_right = x0 + (nx - 1) * sp
    z_top = z0 + (nz - 1) * sp

    # Orthogonal PA frontal DRR at exact 0.5 mm/px (2.0 px/mm), viewer left = Patient Right (+X)
    mu = np.where(vol > -500, np.clip((vol.astype(np.float32) + 1000.0) / 1000.0, 0.0, None), 0.0)
    pa_raw = mu.sum(axis=1)[::-1, ::-1].T  # (nz, nx): row=0 -> z_top, col=0 -> x_right
    W_pa = round((x_right - x0) * 2.0) + 1
    H_pa = round((z_top - z0) * 2.0) + 1
    rr = np.arange(H_pa, dtype=np.float64) * (0.5 / sp)
    cc = np.arange(W_pa, dtype=np.float64) * (0.5 / sp)
    RR, CC = np.meshgrid(rr, cc, indexing="ij")
    pa_2 = ndi.map_coordinates(pa_raw, [RR, CC], order=3, mode="nearest")
    p_lo, p_hi = np.percentile(pa_2[pa_2 > 0], [2, 99.6])
    pa_u8 = np.clip(np.power(np.clip((pa_2 - p_lo) / max(p_hi - p_lo, 1e-6), 0.0, 1.0), 0.85) * 255.0, 0, 255).astype(np.uint8)

    fname = "totalseg-s1138-pa-drr.png"
    Image.fromarray(pa_u8, mode="L").save(bdir / fname, format="PNG", optimize=True)

    landmarks_2d = {
        "Cg": {"x": 179, "y": 244},
        "ZR": {"x": 92, "y": 248},
        "ZL": {"x": 266, "y": 248},
        "ZA_R": {"x": 56, "y": 310},
        "ZA_L": {"x": 300, "y": 310},
        "CoR": {"x": 78, "y": 298},
        "CoL": {"x": 279, "y": 298},
        "JR": {"x": 122, "y": 364},
        "JL": {"x": 236, "y": 364},
        "ANS": {"x": 179, "y": 353},
        "UMR": {"x": 125, "y": 400},
        "UML": {"x": 233, "y": 400},
        "LMR": {"x": 127, "y": 414},
        "LML": {"x": 231, "y": 414},
        "U1": {"x": 179, "y": 408},
        "L1": {"x": 179, "y": 416},
        "AgR": {"x": 99, "y": 444},
        "AgL": {"x": 259, "y": 444},
        "Me": {"x": 179, "y": 500},
    }

    suggested = {
        "id": example_id,
        "label": "Calibrated PA frontal cephalogram DRR · intact mandible & dentition (2.0 px/mm)",
        "description": (
            "Orthogonal posteroanterior frontal DRR (0.5 mm/px = 2.0 px/mm, zero perspective distortion) synthesized "
            "from TotalSegmentator v2.0.1 case s1138 (CC BY 4.0, Zenodo 10047292) with intact cranium, mandible, "
            "and dentition plus editable starting guides for all 19 Grummons & Ricketts landmarks."
        ),
        "expectedResult": (
            "Computes all 4 Grummons paired triangles, 4 horizontal plane cants, 4 MSR midline deviations, "
            "and all 9 Ricketts frontal transverse widths in calibrated millimetres (facial width ~122 mm, MMW ~12.9 mm)."
        ),
        "source": TOTALSEG_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "msrMode": "grummons-z-perp",
                "viewerLeftIsPatientRight": True,
                "calibrationMode": "manual",
                "pixelsPerMm": 2.0,
                "landmarksJson": json.dumps(landmarks_2d, separators=(",", ":")),
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Calibrated orthogonal PA frontal DRR with intact mandible (TotalSegmentator s1138)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "s1138/ct.nii.gz", "url": TOTALSEG_URL, "doi": TOTALSEG_DOI, "sha256": s["ct_sha"]},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "png", "width": W_pa, "height": H_pa, "pixelsPerMm": 2.0}],
        processing_notes=(
            "Synthesized an exact orthogonal posteroanterior ray-sum DRR (viewer left = Patient Right, exact 0.5 mm/px = "
            "2.0 px/mm) from Frankfort-leveled TotalSegmentator v2.0.1 s1138 CT (1.25 mm isotropic), replacing the "
            "mandible-less 7 MB Halle micro-CT TIFF. Verified all 19 Grummons & Ricketts landmarks in Node."
        ),
        citation=TOTALSEG_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=7000126,
    )


def prepare_cbct_panorama(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "cbct-panorama", "dentvoxel-bilateral-arch"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv1_path, dv1_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0001"])
    vol, aff = extract_dentvoxel_ras_crop(dv1_path, (70, 370, 40, 260, 40, 260), step=2)
    fname = "dentvoxel-case01-bilateral-arch.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    arch_points = [
        [26.24, 13.56, -10.27],
        [18.34, 32.25, -10.27],
        [12.55, 45.06, -10.27],
        [3.2, 49.41, -10.27],
        [-1.6, 49.25, -10.27],
        [-11.79, 46.53, -10.27],
        [-18.89, 33.84, -10.27],
        [-26.2, 15.3, -10.27],
    ]

    suggested = {
        "id": example_id,
        "label": "Bilateral full-arch dental CBCT · pre-fitted arch spline (DentVoxel Case 1)",
        "description": (
            "DentVoxel v4 case 1 (CC BY 4.0, Figshare 31239889.v4), full bilateral maxillary and mandibular dental "
            "arch crop at 0.6 mm isotropic RAS with an editable 8-point mandibular horseshoe arch spline derived from "
            "the published FDI tooth centroids."
        ),
        "expectedResult": (
            "Immediately reconstructs a bilateral curved panoramic OPG MPR (ray-sum 10 mm slab) and 20 perpendicular "
            "buccal-lingual cross-sections across both quadrants."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "slabThicknessMm": 10,
                "slabMode": "raysum",
                "crossSectionSpacingMm": 5,
                "crossSectionWidthMm": 24,
                "crossSectionHeightMm": 32,
                "archPointsJson": json.dumps(arch_points, separators=(",", ":")),
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Bilateral full-arch dental CBCT with arch spline (DentVoxel Case 1)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0001.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv1_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.6, 0.6, 0.6]}],
        processing_notes=(
            "Extracted full bilateral jaw bounds [70:370, 40:260, 40:260] from DentVoxel v4 img0001.nii.gz, converted "
            "from LPS to canonical RAS, block-averaged 2x2x2 to 0.6 mm isotropic int16, and computed an 8-point "
            "horseshoe arch spline from the published lower tooth centroids (FDI 47..37)."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=3570108,
    )


def prepare_tooth_segmentation(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "tooth-segmentation", "dentvoxel-lower-arch"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv1_path, dv1_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0001"])
    # Crown-level complete 16-tooth permanent lower arch (Z=[118:166] avoids bifurcated roots & upper occlusion)
    vol, aff = extract_dentvoxel_ras_crop(dv1_path, (88, 352, 42, 232, 118, 166), step=2)
    fname = "dentvoxel-case01-lower-arch.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Complete permanent lower arch · 16 teeth (DentVoxel Case 1)",
        "description": (
            "DentVoxel v4 case 1 (CC BY 4.0, Figshare 31239889.v4), symmetric crown-level single-arch crop of all "
            "16 permanent mandibular teeth (FDI 41–48 and 31–38) at 0.6 mm isotropic RAS."
        ),
        "expectedResult": (
            "Separates 16 tooth candidates (8 right, 8 left) and proposes complete permanent mandibular FDI numbers "
            "41–48 and 31–38 for review."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "arch": "lower",
                "threshold": 2150,
                "minimum": 80,
                "separation": 4.6,
                "midline": 0.8,
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Complete 16-tooth permanent lower arch CBCT (DentVoxel Case 1)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0001.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv1_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.6, 0.6, 0.6]}],
        processing_notes=(
            "Extracted the symmetric crown-level lower arch region [88:352, 42:232, 118:166] from DentVoxel v4 "
            "img0001.nii.gz, converted LPS to canonical RAS, and block-averaged 2x2x2 to 0.6 mm isotropic int16. "
            "Verified in Node to separate all 8 right + 8 left mandibular teeth (FDI 41-48, 31-38, flag='review')."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=1116625,
    )


def prepare_implant_planner(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "implant-planner", "dentvoxel-edentulous-46"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv29_path, dv29_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0029"])
    # Tight right posterior mandible ROI around edentulous #46 gap (#45, #47, right mandibular canal)
    vol, aff = extract_dentvoxel_ras_crop(dv29_path, (88, 224, 72, 224, 44, 188), step=1)
    fname = "dentvoxel-case29-edentulous-46.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Edentulous mandibular molar site (FDI 46) · DentVoxel Case 29",
        "description": (
            "DentVoxel v4 case 29 (CC BY 4.0, Figshare 31239889.v4), 0.3 mm native right posterior mandible crop "
            "showing a genuine missing FDI 46 edentulous ridge between teeth 45 and 47 above the right mandibular "
            "canal, with editable alveolar crest and superior canal wall landmarks."
        ),
        "expectedResult": (
            "Evaluates a 4.1 x 10.0 mm virtual implant at FDI 46 with ~13.2 mm ridge width, >2 mm buccal and lingual "
            "residual walls, ~4.7 mm canal clearance (adequate), and exports the RAS STL plan."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "toothFdi": "46",
                "diameterMm": 4.1,
                "lengthMm": 10.0,
                "taperRatio": 0.9,
                "buccolingualTiltDeg": 0,
                "mesiodistalTiltDeg": 0,
                "subcrestalDepthMm": 0.5,
                "boneThreshold": 350,
                "hazardRadiusMm": 0,
                "crestMmJson": "[18.4,25.2,-17.4]",
                "hazardMmJson": "[21.6,25.2,-32.4]",
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Edentulous mandibular #46 site with mandibular canal (DentVoxel Case 29)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0029.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv29_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.3, 0.3, 0.3]}],
        processing_notes=(
            "Extracted right posterior mandible bounds [88:224, 72:224, 44:188] at native 0.3 mm resolution from "
            "DentVoxel v4 img0029.nii.gz (confirmed missing FDI 46 gap in published segmentation mask) and converted "
            "LPS to canonical RAS int16. Derived editable crest [18.4, 25.2, -17.4] and superior canal wall "
            "[21.6, 25.2, -32.4] guides from the mandible and canal masks."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=3570108,
    )


def prepare_canal_tracer(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "canal-tracer", "dentvoxel-canal"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv1_path, dv1_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0001"])
    # 0.50 mm isotropic: finest spacing within traceTubularCenterline's voxel expansion budget while preserving crisp walls
    vol, aff = extract_dentvoxel_ras_crop(dv1_path, (274, 390, 80, 284, 40, 202), target_spacing_mm=0.50)
    fname = "left-canal-0p5mm.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Left mandibular canal · 0.5 mm with M2 root apex (DentVoxel Case 1)",
        "description": (
            "DentVoxel v4 case 1 (CC BY 4.0, Figshare 31239889.v4), left mandibular canal crop resampled to 0.5 mm "
            "isotropic RAS with editable mandibular foramen, mental foramen, and second-molar (FDI 37) root apex "
            "landmarks derived from the published masks."
        ),
        "expectedResult": (
            "Traces ~67.8 mm left IAN canal centerline with 69/69 measured diameter stations, computes ~7.6 mm "
            "root-apex wall clearance, and exports watertight STL + NIfTI mask offline."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "side": "left",
                "targetIntensity": 320,
                "startMmJson": "[-43.5,-12.0,1.5]",
                "endMmJson": "[-23.1,35.4,-30.3]",
                "rootApexMmJson": "[-27.3,12.9,-18.0]",
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Left mandibular canal 0.5 mm offline mirror (DentVoxel Case 1)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0001.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv1_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.5, 0.5, 0.5]}],
        processing_notes=(
            "Extracted left mandible bounds [274:390, 80:284, 40:202] from DentVoxel v4 img0001.nii.gz, converted LPS "
            "to canonical RAS, and trilinearly resampled to 0.50 mm isotropic (the finest resolution staying within "
            "canal-tracer's Dijkstra search budget: 381k expanded voxels, sharper lumen profiling than 0.6 mm). Added "
            "verified M2 root apex [-27.3, 12.9, -18.0] from Case 1 mask to exercise 3D clearance."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=958744,
    )


def prepare_dental_airway_sinus(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "dental-airway", "dentvoxel-sinus"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv37_path, dv37_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0037"])
    vol, aff = extract_dentvoxel_ras_crop(dv37_path, (248, 354, 106, 258, 210, 344), step=1)
    fname = "left-sinus.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Left maxillary sinus · 0.3 mm offline mirror (DentVoxel Case 37)",
        "description": (
            "DentVoxel v4 case 37 (CC BY 4.0, Figshare 31239889.v4), native 0.3 mm left maxillary sinus crop "
            "with verified interior seed and sinus-floor graft fill calculation."
        ),
        "expectedResult": (
            "Segments the connected left maxillary sinus air pocket within the Z bound, computes sinus volume and "
            "6 mm virtual sinus-floor graft fill volume, and exports NIfTI mask and STL offline."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "mode": "sinus",
                "maxIntensity": -800,
                "zMaxMm": 51,
                "graftLiftMm": 6,
                "seedMmJson": "[-26.4,10.8,34.8]",
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Left maxillary sinus 0.3 mm offline mirror (DentVoxel Case 37)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0037.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv37_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.3, 0.3, 0.3]}],
        processing_notes=(
            "Extracted exact publisher region [248:354, 106:258, 210:344] at native 0.3 mm RAS from DentVoxel v4 "
            "img0037.nii.gz and compressed deterministically as gzipped NIfTI-1 (~3.2 MB vs 88 MB online range)."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=4318368,
    )


def prepare_dental_airway_pharynx(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "dental-airway", "totalseg-pharynx-osa"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    s = build_s1138_leveled_volumes()
    vol = s["vol_1p25"]
    aff = s["aff_1p25"]
    sp = float(aff[0, 0])
    x0, y0, z0 = [float(v) for v in aff[:3, 3]]
    px0, px1 = max(0, round((-42 - x0) / sp)), min(vol.shape[0], round((42 - x0) / sp) + 1)
    py0, py1 = max(0, round((-38 - y0) / sp)), min(vol.shape[1], round((92 - y0) / sp) + 1)
    pz0, pz1 = max(0, round((-136 - z0) / sp)), min(vol.shape[2], round((-56 - z0) / sp) + 1)
    phx = vol[px0:px1, py0:py1, pz0:pz1]
    phx_aff = np.diag([sp, sp, sp, 1.0])
    phx_aff[:3, 3] = [x0 + px0 * sp, y0 + py0 * sp, z0 + pz0 * sp]

    fname = "totalseg-s1138-pharynx.nii.gz"
    save_nifti_deterministic(bdir / fname, phx, phx_aff, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Pharyngeal airway · OSA axial MCA profiling (TotalSegmentator s1138)",
        "description": (
            "TotalSegmentator v2.0.1 case s1138 (CC BY 4.0, Zenodo 10047292), Frankfort-leveled 1.25 mm isotropic "
            "oropharyngeal/velopharyngeal airway crop in calibrated HU with verified interior airway lumen seed."
        ),
        "expectedResult": (
            "Segments the enclosed pharyngeal airway (~19.1 mL, zero leak warnings), locates axial minimum "
            "cross-sectional area (MCA ~118.8 mm² at Z=-107.25 mm), and exports airway STL, mask, and profile CSV."
        ),
        "source": TOTALSEG_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "mode": "airway",
                "maxIntensity": -400,
                "zMinMm": -126,
                "zMaxMm": -70,
                "seedMmJson": "[-0.5,3.5,-84.75]",
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Pharyngeal airway OSA crop (TotalSegmentator s1138)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "s1138/ct.nii.gz", "url": TOTALSEG_URL, "doi": TOTALSEG_DOI, "sha256": s["ct_sha"]},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(phx.shape), "spacingMm": [1.25, 1.25, 1.25]}],
        processing_notes=(
            "Cropped the Frankfort-leveled 1.25 mm TotalSegmentator s1138 CT to X=[-42..42], Y=[-38..92], Z=[-136..-56] "
            "mm (enclosing the closed oral cavity anteriorly so leakGuard passes cleanly) for OSA pharyngeal MCA profiling."
        ),
        citation=TOTALSEG_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=None,
    )


def prepare_third_molar(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "third-molar", "dentvoxel-molars"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv1_path, dv1_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0001"])
    vol, aff = extract_dentvoxel_ras_crop(dv1_path, (278, 371, 136, 248, 68, 179), step=1)
    fname = "left-molars.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    landmarks = {
        "m2OcclusalMm": [-25.2, 17.1, -3.9],
        "m2CejMm": [-26.4, 15.0, -8.7],
        "m2ApexMm": [-27.3, 12.9, -18.0],
        "m2DistalMm": [-26.7, 10.2, -7.2],
        "ramusAnteriorMm": [-36.3, 6.9, -7.5],
        "m3CrownCenterMm": [-31.8, 10.2, -15.9],
        "m3CrownMesialMm": [-31.5, 12.9, -12.6],
        "m3CrownDistalMm": [-33.9, 8.4, -19.8],
        "m3ApexMm": [-37.8, -0.3, -10.8],
        "canalPointsMm": [
            [-42.6, -8.1, -4.2], [-42.3, -7.2, -5.4], [-42.3, -6.6, -6.6], [-42.0, -6.0, -7.8],
            [-42.0, -5.1, -9.0], [-41.4, -4.2, -10.2], [-41.1, -3.3, -11.4], [-40.5, -2.4, -12.6],
            [-40.2, -1.5, -13.8], [-39.6, -0.3, -15.0], [-39.3, 0.6, -16.2], [-38.7, 1.8, -17.4],
            [-38.1, 3.0, -18.6], [-37.5, 4.2, -19.8], [-36.6, 5.4, -21.0], [-36.3, 6.6, -21.9],
            [-35.4, 7.8, -23.1], [-34.8, 9.0, -24.0], [-34.2, 10.2, -24.9], [-33.3, 11.4, -25.8],
            [-32.7, 12.6, -26.4], [-32.1, 13.8, -27.3], [-31.2, 15.0, -27.9], [-30.3, 16.2, -28.8],
        ],
    }

    suggested = {
        "id": example_id,
        "label": "Left impacted third molar (FDI 38) · 0.3 mm offline mirror (DentVoxel Case 1)",
        "description": (
            "DentVoxel v4 case 1 (CC BY 4.0, Figshare 31239889.v4), native 0.3 mm crop of a horizontally impacted "
            "left mandibular third molar (FDI 38) with editable landmarks from the published tooth and canal masks."
        ),
        "expectedResult": (
            "Classifies Horizontal impaction (Winter ~94.8°), Pell & Gregory Class IIC (Ganss 0.49), and computes "
            "3D root-to-canal clearance and oblique reslices offline."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "toothFdi": "38",
                "canalRadiusMm": 1.16,
                "landmarksJson": json.dumps(landmarks, separators=(",", ":")),
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Left impacted third molar FDI 38 offline mirror (DentVoxel Case 1)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0001.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv1_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.3, 0.3, 0.3]}],
        processing_notes=(
            "Extracted exact publisher region [278:371, 136:248, 68:179] at native 0.3 mm RAS from DentVoxel v4 "
            "img0001.nii.gz and saved as deterministic gzipped NIfTI-1 (~1.72 MB vs 88 MB online range)."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=2312704,
    )


def prepare_tmj_space(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "tmj-space", "dentvoxel-joints"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    dv3_path, dv3_sha = fetch_zip_member(DENTVOXEL_URL, DENTVOXEL_CASES["0003"])
    # Tight bilateral TMJ crop block-averaged 2x2x2 to 0.6 mm: 1.88 MB (47x smaller than 89 MB online) & resolves ALL 12/12 joint spaces!
    vol, aff = extract_dentvoxel_ras_crop(dv3_path, (0, 440, 144, 398, 244, 344), step=2)
    fname = "tmj-region-0p6mm.nii.gz"
    save_nifti_deterministic(bdir / fname, vol, aff, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Bilateral TMJ joints · all 12 spaces resolved (DentVoxel Case 3)",
        "description": (
            "DentVoxel v4 case 3 (CC BY 4.0, Figshare 31239889.v4), bilateral posterior TMJ crop at 0.6 mm isotropic "
            "RAS with editable condyle center and long-axis angle guides. Bite position was not documented; avoid "
            "comparing directly against closed-mouth clinical norms."
        ),
        "expectedResult": (
            "Resolves all 12/12 bilateral Ikeda-Kawamura joint spaces (right and left AJS, SJS, PJS, MJS, CJS, LJS) "
            "and Pullinger-Hollender concentricity offline."
        ),
        "source": DENTVOXEL_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": fname}],
        "automation": {
            "parameters": {
                "side": "bilateral",
                "boneThreshold": 400,
                "rightCenterMmJson": "[51.3,-30.6,35.7]",
                "leftCenterMmJson": "[-47.4,-34.5,35.7]",
                "rightAngleDeg": 18.7,
                "leftAngleDeg": -11.6,
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Bilateral TMJ joint-space offline mirror (DentVoxel Case 3)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "DentVoxel_Dataset/image/img0003.nii.gz", "url": DENTVOXEL_URL, "doi": DENTVOXEL_DOI, "sha256": dv3_sha},
        ],
        files_spec=[{"role": "image", "name": fname, "format": "nifti-gz", "shape": list(vol.shape), "spacingMm": [0.6, 0.6, 0.6]}],
        processing_notes=(
            "Extracted bilateral condylar/glenoid fossa bounds [0:440, 144:398, 244:344] from DentVoxel v4 "
            "img0003.nii.gz, converted LPS to canonical RAS, and block-averaged 2x2x2 to 0.6 mm isotropic int16 "
            "(~1.88 MB vs 89.5 MB online / 18.55 MB uncompressed). At boneThreshold=400, all 12/12 bilateral joint "
            "spaces (R/L AJS, SJS, PJS, MJS, CJS, LJS) resolve cleanly with zero missing rays."
        ),
        citation=DENTVOXEL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=18550752,
    )


def prepare_periapical_cbct(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "periapical-cbct", "invaginatus-longitudinal"
    bdir = staging_root / "examples-wave2" / app_id / example_id

    # T1 Baseline (2024-01-01 Pre-op): exact pinned ZIP range from publisherExample.js
    pre_path, pre_sha = fetch_url(
        AGRAWAL_PRE_URL,
        filename="agrawal_case1_preop_range.bin",
        byte_range=AGRAWAL_PRE_RANGE,
        expected_sha256=AGRAWAL_PRE_SHA,
    )
    raw_pre = pre_path.read_bytes()
    vals_t1 = np.empty((110, 100, 110), dtype=np.int16)
    plane_bytes = 204 * 204 * 2
    end = len(raw_pre)
    for z in range(109, -1, -1):
        desc = end - 16
        sig_d, _, length, size = struct.unpack_from("<IIII", raw_pre, desc)
        start = desc - length
        end = start - 91
        if struct.unpack_from("<I", raw_pre, end)[0] != 0x04034B50 or sig_d != 0x08074B50:
            raise ValueError("Unexpected Agrawal pre-op ZIP record layout")
        rec = zlib.decompress(raw_pre[start : start + length], -15)
        plane = np.frombuffer(rec[size - plane_bytes :], dtype="<u2").reshape(204, 204)
        sub = plane[48:148, 24:134][::-1, ::-1].astype(np.int32) - 1000
        vals_t1[:, :, z] = sub.T.astype(np.int16)
    if end != 0:
        raise ValueError("Unexpected Agrawal pre-op slice count")
    aff_t1 = np.diag([0.3, 0.3, 0.3, 1.0])
    aff_t1[:3, 3] = [-9.3, -13.5, -10.65]
    fname_t1 = "apical-t1.nii.gz"
    save_nifti_deterministic(bdir / fname_t1, vals_t1, aff_t1, dtype=np.int16)

    # T2 Follow-up (2024-11-27 Post-op, 11 months later): parse all 301 local ZIP records from contiguous range
    post_path, post_sha = fetch_url(
        AGRAWAL_POST_URL,
        filename="agrawal_case1_postop_zslab_162_462.bin",
        byte_range=AGRAWAL_POST_RANGE,
        expected_sha256=AGRAWAL_POST_SHA,
    )
    blob = post_path.read_bytes()
    mv = memoryview(blob)
    slices = []
    pos = 0
    while pos + 30 <= len(blob):
        if struct.unpack_from("<I", blob, pos)[0] != 0x04034B50:
            break
        _, _, flags, cm, _, _, _, csz, _, fn_len, ex_len = struct.unpack_from("<IHHHHHIIIHH", blob, pos)
        dstart = pos + 30 + fn_len + ex_len
        if dstart >= len(blob):
            break
        if flags & 0x08:
            # Data descriptor follows compressed data; bound slice window to avoid O(N^2) copies
            window = mv[dstart : min(len(blob), dstart + 600_000)]
            decomp = zlib.decompressobj(-15)
            try:
                raw = decomp.decompress(window) + decomp.flush()
            except zlib.error:
                break
            if not decomp.eof:
                break
            consumed = len(window) - len(decomp.unused_data)
            pos = dstart + consumed
            if pos + 4 <= len(blob):
                pos += 16 if struct.unpack_from("<I", blob, pos)[0] == 0x08074B50 else 12
        else:
            if dstart + csz > len(blob):
                break
            raw = zlib.decompress(mv[dstart : dstart + csz], -15) if cm == 8 else bytes(mv[dstart : dstart + csz])
            pos = dstart + csz
        ds = pydicom.dcmread(io.BytesIO(raw), force=True)
        if not hasattr(ds, "ImagePositionPatient"):
            continue
        ipp = [float(v) for v in ds.ImagePositionPatient]
        px = [float(v) for v in ds.PixelSpacing]
        slope = float(getattr(ds, "RescaleSlope", 1.0))
        inter = float(getattr(ds, "RescaleIntercept", -1000.0))
        hu = ds.pixel_array.astype(np.float32) * slope + inter
        slices.append((ipp[2], ipp, px, hu))

    if len(slices) < 250:
        raise ValueError(f"Expected ~301 post-op axial slices, parsed {len(slices)}")
    slices.sort(key=lambda s: s[0])
    z_coords = np.array([s[0] for s in slices])
    ipp0 = slices[0][1]
    px_sp = slices[0][2]
    dz_real = float(np.median(np.diff(z_coords)))
    vol_xyz = np.transpose(np.stack([s[3] for s in slices], axis=2), (1, 0, 2))
    M = np.diag([-0.3 / px_sp[1], -0.3 / px_sp[0], 0.3 / dz_real])
    off = [(9.3 - ipp0[0]) / px_sp[1], (13.5 - ipp0[1]) / px_sp[0], (-10.65 - z_coords[0]) / dz_real]
    t2_res = ndi.affine_transform(vol_xyz, matrix=M, offset=off, output_shape=(110, 100, 110), order=1, mode="constant", cval=-1000.0)
    vals_t2 = np.clip(np.rint(t2_res), -1024, 3071).astype(np.int16)
    fname_t2 = "apical-t2.nii.gz"
    save_nifti_deterministic(bdir / fname_t2, vals_t2, aff_t1, dtype=np.int16)

    suggested = {
        "id": example_id,
        "label": "Longitudinal periapical healing · pre-op & 11-month follow-up (Case 1)",
        "description": (
            "Deep Agrawal, Zenodo 16738223 (CC BY 4.0), Case 1 paired pre-operative (2024-01-01) and 11-month "
            "post-operative follow-up (2024-11-27) CBCT crops at matched 0.3 mm isotropic RAS with independently "
            "confirmed T1 and T2 radiolucency seeds."
        ),
        "expectedResult": (
            "Segments baseline T1 (~109.1 mm³, 10.2 mm, CBCTPAI 5) and 11-month follow-up T2 (~12.2 mm³, 4.7 mm, "
            "CBCTPAI 4), quantifying 88.8% volume reduction (Significant healing, CBCTPAI delta -1)."
        ),
        "source": AGRAWAL_DOI,
        "license": "CC-BY-4.0",
        "files": [
            {"role": "baseline", "name": fname_t1},
            {"role": "followup", "name": fname_t2},
        ],
        "automation": {
            "parameters": {
                "seedRasMm": "[7.8,3.0,7.95]",
                "t2SeedRasMm": "[9.9,9.0,7.95]",
                "upperHu": 280,
                "lowerHu": -850,
                "maxRadiusMm": 12,
                "detachCanal": True,
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Paired longitudinal pre-op & 11-month follow-up periapical CBCT (Agrawal Case 1)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "Case 1 Pre-operative CBCT DICOM.zip (axial slab)", "url": AGRAWAL_PRE_URL, "doi": AGRAWAL_DOI, "sha256": pre_sha},
            {"name": "Case 1 Post-operative CBCT.zip (11-mo follow-up axial slab)", "url": AGRAWAL_POST_URL, "doi": AGRAWAL_DOI, "sha256": post_sha},
        ],
        files_spec=[
            {"role": "baseline", "name": fname_t1, "format": "nifti-gz", "shape": [110, 100, 110], "spacingMm": [0.3, 0.3, 0.3]},
            {"role": "followup", "name": fname_t2, "format": "nifti-gz", "shape": [110, 100, 110], "spacingMm": [0.3, 0.3, 0.3]},
        ],
        processing_notes=(
            "Extracted matched 0.3 mm RAS maxillary periapical crops (110x100x110, origin [-9.3, -13.5, -10.65]) from "
            "Agrawal Case 1 Pre-op (2024-01-01, 0.3 mm native) and Case 1 Post-op (2024-11-27, 0.115 mm native "
            "trilinearly resampled onto the exact T1 RAS grid). Verified independently placed T1 [7.8,3.0,7.95] and "
            "T2 [9.9,9.0,7.95] seeds at upperHu=280: T1 109.05 mm³ (CBCTPAI 5) -> T2 12.23 mm³ (CBCTPAI 4), 88.8% healing."
        ),
        citation=AGRAWAL_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=2420352,
    )


def prepare_cbct_ios_fuse(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "cbct-ios-fuse", "paired-lower-arch"
    bdir = staging_root / "examples-wave2" / app_id / example_id

    cbct_path, cbct_sha = fetch_url(
        XIANGLI_URL,
        filename="xiangli_021_cbct.nii.gz",
        byte_range=XIANGLI_CBCT_RANGE,
        expected_sha256=XIANGLI_CBCT_SHA,
    )
    arr = np.asarray(nib.load(str(cbct_path)).dataobj)
    sub = arr[156:474, 290:516, 44:162][::-1, :, :].astype(np.float32)
    orig_old = np.array([0.0 + 473 * (-0.249), -150.147 + 290 * 0.249, -103.0 + 44 * 0.25], dtype=np.float64)
    sp_old = np.array([0.249, 0.249, 0.25], dtype=np.float64)
    sp_new = np.array([0.35, 0.35, 0.35], dtype=np.float64)
    ratio = sp_new / sp_old
    out_sh = tuple(round(s / r) for s, r in zip(sub.shape, ratio))
    res = ndi.affine_transform(sub, matrix=np.diag(ratio), offset=0.5 * (ratio - 1.0), output_shape=out_sh, order=1, mode="nearest")
    vol_i16 = np.clip(np.rint(res), -32768, 32767).astype(np.int16)
    aff_new = np.diag([0.35, 0.35, 0.35, 1.0])
    aff_new[:3, 3] = orig_old + 0.5 * (sp_new - sp_old)
    fname_cbct = "mandible-0p35mm.nii.gz"
    save_nifti_deterministic(bdir / fname_cbct, vol_i16, aff_new, dtype=np.int16)

    ios_path, ios_sha = fetch_zip_member(XIANGLI_URL, XIANGLI_LOWER_STL)
    ios_raw = trimesh.load(str(ios_path), force="mesh", process=False)
    ios_dec = decimate_voxel_cluster(ios_raw, 0.42)
    fname_ios = "lower-45k.stl"
    write_binary_stl_deterministic(ios_dec, bdir / fname_ios)

    suggested = {
        "id": example_id,
        "label": "Matched lower arch · CBCT & intraoral scan (Xiang Li Case 021)",
        "description": (
            "Matched acquisition from Xiang Li, 3D multimodal dental dataset based on CBCT and oral scan, v3 (case 021, "
            "CC BY 4.0, Figshare 26965903.v3). Compact offline-ready 0.35 mm mandible CBCT and header-stripped, "
            "decimated (~49k tris) lower IOS mesh with four tooth-cusp correspondences."
        ),
        "expectedResult": (
            "Converges via Horn fiducials + trimmed ICP to ~0.87 mm surface RMS (~0.46 mm median) in <1 s offline "
            "and exports the aligned STL and multi-planar contour QA."
        ),
        "source": XIANGLI_DOI,
        "license": "CC-BY-4.0",
        "files": [
            {"role": "cbct", "name": fname_cbct},
            {"role": "ios", "name": fname_ios},
        ],
        "automation": {
            "parameters": {
                "mode": "fiducial-plus-icp",
                "thresholdHu": 1350,
                "trimFraction": 0.65,
                "maxIterations": 60,
                "cbctFiducialsJson": "{\"46\":[-98.355,-47.808,-72.75],\"43\":[-88.146,-31.374,-72.5],\"33\":[-67.977,-30.876,-71.75],\"36\":[-54.531,-51.045,-71.75]}",
                "iosFiducialsJson": "{\"46\":[19.066,-6.953,-2.041],\"43\":[10.053,-1.966,14.429],\"33\":[-10.002,-1.34,15.863],\"36\":[-24.751,-8.328,-2.005]}",
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Matched lower arch CBCT + IOS offline mirror (Xiang Li Case 021)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "021/021_cbct/021_cbct.nii.gz", "url": XIANGLI_URL, "doi": XIANGLI_DOI, "sha256": cbct_sha},
            {"name": "021/021_ios/021_LowerJawScan.stl", "url": XIANGLI_URL, "doi": XIANGLI_DOI, "sha256": ios_sha},
        ],
        files_spec=[
            {"role": "cbct", "name": fname_cbct, "format": "nifti-gz", "shape": list(vol_i16.shape), "spacingMm": [0.35, 0.35, 0.35]},
            {"role": "ios", "name": fname_ios, "format": "stl", "triangles": len(ios_dec.faces)},
        ],
        processing_notes=(
            "Extracted exact mandible CBCT crop [156:474, 290:516, 44:162] from Xiang Li v3 case 021, resampled to "
            "0.35 mm isotropic gzipped NIfTI-1 (~4.4 MB vs 191 MB online), and decimated 021_LowerJawScan.stl to "
            "~49k triangles (~2.3 MB vs 9.8 MB) with scrubbed binary STL header, retaining exact IOS coordinates. "
            "Verified in Node: 0.873 mm RMS, 0.457 mm median, zero warnings."
        ),
        citation=XIANGLI_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=16961200 + 9830784,
    )


def prepare_prep_checker(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "prep-checker", "molar-preparation"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    prep_path, prep_sha = fetch_zip_member(HE_PREP_URL, HE_PREP36)
    raw_mesh = trimesh.load(str(prep_path), force="mesh", process=False)
    clean_mesh = clean_manifold_outward_mesh(raw_mesh)
    fname = "g1-r1-prep-36-clean.stl"
    write_binary_stl_deterministic(clean_mesh, bdir / fname)

    suggested = {
        "id": example_id,
        "label": "Prepared bench molar (FDI 36) · manifold-repaired optical scan",
        "description": (
            "Qihang He et al., Figshare v1 (CC BY 4.0, 34067511.v1). Measured surface of a physical printed molar "
            "after robotic crown preparation (G1-R-1-A, FDI 36), repaired to a clean, outward-wound manifold binary "
            "STL (zero flipped/non-manifold edges). No open-licensed opposing antagonist arch is included."
        ),
        "expectedResult": (
            "Evaluates axial wall taper, Total Occlusal Convergence, and undercuts with zero mesh-winding warnings. "
            "Clearance requires an articulated opposing scan."
        ),
        "source": HE_DOI,
        "license": "CC-BY-4.0",
        "files": [{"role": "preparation", "name": fname}],
        "automation": {
            "parameters": {
                "arch": "mandibular",
                "toothSide": "left",
                "pathTiltXDeg": 18,
                "pathTiltYDeg": 1,
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Manifold-repaired prepared molar FDI 36 optical scan (He et al.)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "g1-r1-prep-36.stl", "url": HE_PREP_URL, "doi": HE_DOI, "sha256": prep_sha},
        ],
        files_spec=[{"role": "preparation", "name": fname, "format": "stl", "triangles": len(clean_mesh.faces)}],
        processing_notes=(
            "Removed 31 non-manifold edges and 12 flipped half-edges from He et al. g1-r1-prep-36.stl (converted from "
            "4.20 MB ASCII STL to 751 KB scrubbed binary STL, 15,017 tris), achieving flippedEdgeCount=0, "
            "nonManifoldEdgeCount=0, hasConsistentWinding=True (eliminating the inconsistent winding warning). "
            "Note: DTU FDI 16 Crown Dataset (Figshare 35039497) is CC-BY-NC-SA 4.0 (non-commercial) and ProsthoObjects3D "
            "(Zenodo 18488594) contains single-arch scans without opposing antagonists, so no permissive opposing mesh exists."
        ),
        citation=HE_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=4203098,
    )


def prepare_arch_analysis(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "arch-analysis", "xiangli-permanent-arches"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    up_path, up_sha = fetch_zip_member(XIANGLI_URL, XIANGLI_UPPER_STL)
    lo_path, lo_sha = fetch_zip_member(XIANGLI_URL, XIANGLI_LOWER_STL)

    # Proper det=+1 rotation (-x, +z, +y) from Xiang Li IOS coordinates into canonical RAS (+X Right, +Y Anterior, +Z Superior)
    R_xl = np.array([[-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]], dtype=np.float64)
    assert abs(np.linalg.det(R_xl) - 1.0) < 1e-9

    m_up_raw = trimesh.load(str(up_path), force="mesh", process=False)
    m_up_raw.vertices = (R_xl @ m_up_raw.vertices.T).T
    m_up = decimate_voxel_cluster(m_up_raw, 0.42)

    m_lo_raw = trimesh.load(str(lo_path), force="mesh", process=False)
    m_lo_raw.vertices = (R_xl @ m_lo_raw.vertices.T).T
    m_lo = decimate_voxel_cluster(m_lo_raw, 0.42)

    fname_up = "upper-arch-ras.stl"
    fname_lo = "lower-arch-ras.stl"
    write_binary_stl_deterministic(m_up, bdir / fname_up)
    write_binary_stl_deterministic(m_lo, bdir / fname_lo)

    def snap_point(verts: np.ndarray, x: float, y: float, is_upper: bool, radius: float = 1.8) -> list[float]:
        d2 = (verts[:, 0] - x) ** 2 + (verts[:, 1] - y) ** 2
        mask = d2 <= radius * radius
        if not np.any(mask):
            p = verts[int(np.argmin(d2))]
            return [round(float(v), 2) for v in p]
        cand = verts[mask]
        z_target = np.percentile(cand[:, 2], 10 if is_upper else 90)
        score = (cand[:, 0] - x) ** 2 + (cand[:, 1] - y) ** 2 + 0.5 * (cand[:, 2] - z_target) ** 2
        p = cand[int(np.argmin(score))]
        return [round(float(v), 2) for v in p]

    raw_upper_xy = {
        "11": {"mesial": (0.5, 22.8), "cusp": (4.8, 22.8), "distal": (9.0, 21.8)},
        "12": {"mesial": (9.0, 21.6), "cusp": (12.2, 20.6), "distal": (15.2, 19.0)},
        "13": {"mesial": (15.3, 18.8), "cusp": (18.0, 16.0), "distal": (20.2, 12.6)},
        "14": {"mesial": (20.3, 12.4), "cusp": (21.2, 9.2), "distal": (22.0, 5.8)},
        "15": {"mesial": (22.1, 5.6), "cusp": (23.3, 2.8), "distal": (24.5, -0.2)},
        "16": {"mesial": (24.6, -0.4), "cusp": (25.4, -5.2), "distal": (26.2, -10.2)},
        "21": {"mesial": (0.0, 22.8), "cusp": (-3.8, 22.6), "distal": (-7.8, 21.2)},
        "22": {"mesial": (-8.0, 21.0), "cusp": (-10.8, 19.3), "distal": (-13.4, 17.2)},
        "23": {"mesial": (-13.6, 17.0), "cusp": (-15.5, 13.8), "distal": (-17.0, 10.2)},
        "24": {"mesial": (-17.1, 10.0), "cusp": (-17.8, 6.7), "distal": (-18.4, 3.4)},
        "25": {"mesial": (-18.5, 3.2), "cusp": (-19.2, 0.2), "distal": (-19.8, -2.8)},
        "26": {"mesial": (-19.9, -3.0), "cusp": (-21.2, -7.8), "distal": (-22.5, -12.6)},
    }
    raw_lower_xy = {
        "41": {"mesial": (2.6, 20.4), "cusp": (4.8, 20.6), "distal": (7.3, 19.6)},
        "42": {"mesial": (7.3, 19.2), "cusp": (9.7, 17.8), "distal": (12.2, 16.2)},
        "43": {"mesial": (12.4, 16.0), "cusp": (15.2, 14.0), "distal": (17.8, 11.4)},
        "44": {"mesial": (18.0, 11.2), "cusp": (19.4, 8.2), "distal": (20.8, 5.2)},
        "45": {"mesial": (20.9, 5.0), "cusp": (21.7, 1.8), "distal": (22.5, -1.6)},
        "46": {"mesial": (22.6, -1.8), "cusp": (24.2, -6.5), "distal": (25.6, -11.6)},
        "31": {"mesial": (2.2, 20.0), "cusp": (0.0, 19.6), "distal": (-2.5, 19.2)},
        "32": {"mesial": (-2.7, 19.0), "cusp": (-5.3, 18.0), "distal": (-7.8, 16.6)},
        "33": {"mesial": (-8.0, 16.2), "cusp": (-10.5, 13.6), "distal": (-12.6, 10.6)},
        "34": {"mesial": (-12.8, 10.4), "cusp": (-14.4, 7.6), "distal": (-15.8, 4.6)},
        "35": {"mesial": (-16.0, 4.4), "cusp": (-17.4, 1.2), "distal": (-18.6, -2.0)},
        "36": {"mesial": (-18.8, -2.2), "cusp": (-20.4, -7.2), "distal": (-21.8, -12.4)},
    }
    landmarks = {
        "upper": {fdi: {k: snap_point(m_up.vertices, xy[0], xy[1], True) for k, xy in pts.items()} for fdi, pts in raw_upper_xy.items()},
        "lower": {fdi: {k: snap_point(m_lo.vertices, xy[0], xy[1], False) for k, xy in pts.items()} for fdi, pts in raw_lower_xy.items()},
    }

    suggested = {
        "id": example_id,
        "label": "Permanent dentition IOS · paired upper & lower with 24-tooth landmarks",
        "description": (
            "Xiang Li, 3D multimodal dental dataset based on CBCT and oral scan, v3 (case 021, CC BY 4.0, "
            "Figshare 26965903.v3). Trimmed adult permanent-dentition optical intraoral scans without plaster bases, "
            "oriented in canonical RAS and pre-populated with editable cusp/mesial/distal 3D landmarks for teeth 16–26 and 46–36."
        ),
        "expectedResult": (
            "Immediately computes Bolton Anterior (~78.3%) and Overall (~92.4%) ratios, Little's Irregularity Index, "
            "upper/lower intercanine and intermolar widths, arch-length discrepancy, and Curve of Spee with zero warnings."
        ),
        "source": XIANGLI_DOI,
        "license": "CC-BY-4.0",
        "files": [
            {"role": "upper", "name": fname_up},
            {"role": "lower", "name": fname_lo},
        ],
        "automation": {
            "parameters": {
                "landmarksJson": json.dumps(landmarks, separators=(",", ":")),
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Paired permanent-dentition IOS arches with 24-tooth landmarks (Xiang Li Case 021)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "021/021_ios/021_UpperJawScan.stl", "url": XIANGLI_URL, "doi": XIANGLI_DOI, "sha256": up_sha},
            {"name": "021/021_ios/021_LowerJawScan.stl", "url": XIANGLI_URL, "doi": XIANGLI_DOI, "sha256": lo_sha},
        ],
        files_spec=[
            {"role": "upper", "name": fname_up, "format": "stl", "triangles": len(m_up.faces)},
            {"role": "lower", "name": fname_lo, "format": "stl", "triangles": len(m_lo.faces)},
        ],
        processing_notes=(
            "Extracted paired permanent-dentition IOS scans 021_UpperJawScan.stl and 021_LowerJawScan.stl from Xiang Li "
            "v3 (CC-BY-4.0), applied proper det=+1 rotation (-x,+z,+y) into canonical RAS, decimated via 0.42 mm voxel "
            "clustering (~58k / ~49k tris, 5.1 MB total vs 15.0 MB plaster casts), and snapped all 24 permanent tooth "
            "mesial/cusp/distal landmarks onto the occlusal surfaces (verified Bolton Ant 78.26%, Overall 92.38%)."
        ),
        citation=XIANGLI_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=7500034 + 7500034,
    )


def prepare_ios_superimpose(staging_root: Path) -> dict[str, Any]:
    app_id, example_id = "ios-superimpose", "molar-crown-reduction"
    bdir = staging_root / "examples-wave2" / app_id / example_id
    s_path, s_sha = fetch_zip_member(HE_RAW_URL, HE_G1_R1_S)
    a_path, a_sha = fetch_zip_member(HE_RAW_URL, HE_G1_R1_A)

    # Preserve pristine watertight outward-wound topology (flipped=0, nonManifold=0, isOutwardClosed=True);
    # only scrub the 80-byte binary STL header so ios-superimpose emits zero winding warnings.
    m_t1 = trimesh.load(str(s_path), force="mesh", process=False)
    m_t2 = trimesh.load(str(a_path), force="mesh", process=False)

    fname_t1 = "molar36-intact-t1.stl"
    fname_t2 = "molar36-prepared-t2.stl"
    write_binary_stl_deterministic(m_t1, bdir / fname_t1)
    write_binary_stl_deterministic(m_t2, bdir / fname_t2)

    suggested = {
        "id": example_id,
        "label": "Molar crown occlusal reduction · intact T1 vs prepared T2 (He et al. FDI 36)",
        "description": (
            "Qihang He et al., Figshare v1 (CC BY 4.0, 34067511.v1). Paired watertight outward-wound optical scans "
            "of intact pre-preparation molar (G1-R-1-S, T1) and post-preparation reduced molar (G1-R-1-A, T2) of "
            "the same physical FDI 36 specimen with stable non-occlusal reference walls."
        ),
        "expectedResult": (
            "Trimmed ICP converges well below the 150 µm wear-validity gate (~6–15 µm RMS, zero warnings) and "
            "computes full occlusal tissue-loss depth (~2.17 mm max), worn area, and integrated volume loss."
        ),
        "source": HE_DOI,
        "license": "CC-BY-4.0",
        "files": [
            {"role": "baseline", "name": fname_t1},
            {"role": "followup", "name": fname_t2},
        ],
        "automation": {
            "parameters": {
                "referenceRegion": "trimmed-whole",
                "trimFraction": 0.45,
                "wearThresholdMm": 0.15,
                "displayRangeMm": 2.0,
            }
        },
    }
    return write_bundle_metadata(
        bdir,
        app_id=app_id,
        example_id=example_id,
        title="Paired intact vs prepared molar #36 surface-loss scan pair (He et al.)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "01_Raw_Scans/Main_Specimens/G1/G1-R-1-S.stl", "url": HE_RAW_URL, "doi": HE_DOI, "sha256": s_sha},
            {"name": "01_Raw_Scans/Main_Specimens/G1/G1-R-1-A.stl", "url": HE_RAW_URL, "doi": HE_DOI, "sha256": a_sha},
        ],
        files_spec=[
            {"role": "baseline", "name": fname_t1, "format": "stl", "triangles": len(m_t1.faces)},
            {"role": "followup", "name": fname_t2, "format": "stl", "triangles": len(m_t2.faces)},
        ],
        processing_notes=(
            "Extracted paired watertight outward-wound optical scans G1-R-1-S.stl (87,820 tris, intact baseline) and "
            "G1-R-1-A.stl (82,702 tris, reduced follow-up) of specimen G1-R-1 from He et al. Figshare 34067511.v1 "
            "(CC-BY-4.0), scrubbed the 80-byte binary STL headers while preserving exact manifold topology "
            "(flippedEdgeCount=0, nonManifoldEdgeCount=0, zero warnings; 8.13 MB total vs 15.0 MB plaster casts). "
            "Replaces growing-child plaster casts that failed the 150 µm RMS gate at 769.6 µm."
        ),
        citation=HE_CITATION,
        suggested_example=suggested,
        tier="B",
        replaces_bytes=7500034 + 7500084,
    )


BUILDERS = {
    "cbct-ceph": [prepare_cbct_ceph],
    "ceph-3d": [prepare_ceph_3d],
    "pa-ceph": [prepare_pa_ceph],
    "cbct-panorama": [prepare_cbct_panorama],
    "tooth-segmentation": [prepare_tooth_segmentation],
    "implant-planner": [prepare_implant_planner],
    "canal-tracer": [prepare_canal_tracer],
    "dental-airway": [prepare_dental_airway_sinus, prepare_dental_airway_pharynx],
    "third-molar": [prepare_third_molar],
    "tmj-space": [prepare_tmj_space],
    "periapical-cbct": [prepare_periapical_cbct],
    "cbct-ios-fuse": [prepare_cbct_ios_fuse],
    "prep-checker": [prepare_prep_checker],
    "arch-analysis": [prepare_arch_analysis],
    "ios-superimpose": [prepare_ios_superimpose],
}


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare Wave 2 Tier B 3D dental example bundles.")
    parser.add_argument("--apps", default="", help="Comma-separated subset of app IDs to build (default: all 15)")
    parser.add_argument("--verify", action="store_true", help="Verify staged bundles after building")
    args = parser.parse_args()

    staging_root = default_staging_root()
    selected = [a.strip() for a in args.apps.split(",") if a.strip()] if args.apps else list(BUILDERS.keys())
    unknown = [a for a in selected if a not in BUILDERS]
    if unknown:
        print(f"Unknown app(s): {unknown}", file=sys.stderr)
        return 2

    staged: list[dict[str, Any]] = []
    for app_id in selected:
        for fn in BUILDERS[app_id]:
            print(f"\n==> Preparing {app_id} ({fn.__name__}) ...")
            prov = fn(staging_root)
            bdir = staging_root / "examples-wave2" / prov["app"] / prov["exampleId"]
            if args.verify:
                verify_bundle(bdir)
            staged.append(prov)
            print(
                f"    OK {prov['app']}/{prov['exampleId']}: "
                f"{format_bytes(prov['totalBytes'])} ({len(prov['files'])} file(s), {prov['license']})"
            )

    print(f"\nPrepared {len(staged)} Tier B 3D dental bundle(s) under {staging_root / 'examples-wave2'}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
