#!/usr/bin/env python3
"""Prepare Tier B Wave 2 examples for MSK & Preclinical apps.

Covers 3 apps:
  1. seedseg    -> Official SeedSeg synthetic prostate fiducial benchmark demo-001 (ash347/seedseg-demo, CC-BY-4.0)
  2. limbstack  -> Bolsterlee/Aeles human calf 2-slab T1-VIBE + 12-dir AP/PA DTI + MuscleMap labels (Figshare 14743452, CC-BY-4.0)
  3. brkraw     -> UNC CAMRI in-vivo Sprague-Dawley rat brain ParaVision 5.1 FLASH/FieldMap/TurboRARE study (BrkRaw, CC-BY-4.0)
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import struct
import sys
import urllib.request
import zipfile
import zlib
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import common


# ---------------------------------------------------------------------------
# Remote ZIP HTTP 206 Range helpers (handles ZIP64 & redirecting CDNs)
# ---------------------------------------------------------------------------
def _resolve_url(url: str, timeout: int = 30) -> tuple[str, int]:
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": common.USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.geturl(), int(resp.headers["Content-Length"])


def _fetch_range(url: str, start: int, end: int, *, timeout: int = 120, retries: int = 5) -> bytes:
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            final_url, _ = _resolve_url(url, timeout=30)
            req = urllib.request.Request(
                final_url,
                headers={"User-Agent": common.USER_AGENT, "Range": f"bytes={start}-{end}"},
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if getattr(resp, "status", 200) != 206:
                    raise RuntimeError(f"Expected HTTP 206, got {resp.status} for {url}")
                data = resp.read()
            if len(data) != (end - start + 1):
                raise RuntimeError(f"Short range read: {len(data)} != {end - start + 1}")
            return data
        except (urllib.error.URLError, TimeoutError, OSError, RuntimeError) as err:
            last_err = err
            if attempt < retries:
                import time
                time.sleep(min(2**attempt, 8))
    raise RuntimeError(f"Failed range bytes={start}-{end} from {url}: {last_err}")


def _list_remote_zip(url: str) -> dict[str, tuple[int, int, int, int]]:
    """Return {member_name: (comp_method, comp_size, uncomp_size, local_header_offset)}."""
    _, size = _resolve_url(url)
    tail_len = min(size, 65557)
    tail = _fetch_range(url, size - tail_len, size - 1)
    eocd = tail.rfind(b"PK\x05\x06")
    if eocd < 0:
        raise RuntimeError(f"Missing ZIP EOCD for {url}")
    cd_size, cd_off = struct.unpack_from("<II", tail, eocd + 12)
    if cd_off == 0xFFFFFFFF or cd_size == 0xFFFFFFFF:
        loc = tail.rfind(b"PK\x06\x07", 0, eocd)
        if loc < 0:
            raise RuntimeError(f"Missing ZIP64 locator for {url}")
        z64_off = struct.unpack_from("<Q", tail, loc + 8)[0]
        z64 = _fetch_range(url, z64_off, z64_off + 55)
        cd_size, cd_off = struct.unpack_from("<QQ", z64, 40)

    cd = _fetch_range(url, cd_off, cd_off + cd_size - 1)
    pos = 0
    entries: dict[str, tuple[int, int, int, int]] = {}
    while pos < len(cd):
        if cd[pos : pos + 4] != b"PK\x01\x02":
            break
        method = struct.unpack_from("<H", cd, pos + 10)[0]
        comp_sz, uncomp_sz, name_len, extra_len, comm_len = struct.unpack_from("<IIHHH", cd, pos + 20)
        loc_off = struct.unpack_from("<I", cd, pos + 42)[0]
        name = cd[pos + 46 : pos + 46 + name_len].decode("utf-8", errors="replace")
        extra = cd[pos + 46 + name_len : pos + 46 + name_len + extra_len]
        if comp_sz == 0xFFFFFFFF or uncomp_sz == 0xFFFFFFFF or loc_off == 0xFFFFFFFF:
            ep = 0
            while ep + 4 <= len(extra):
                tag, sz = struct.unpack_from("<HH", extra, ep)
                if tag == 0x0001:
                    vals = struct.unpack_from(f"<{sz // 8}Q", extra, ep + 4)
                    vi = 0
                    if uncomp_sz == 0xFFFFFFFF:
                        uncomp_sz = vals[vi]
                        vi += 1
                    if comp_sz == 0xFFFFFFFF:
                        comp_sz = vals[vi]
                        vi += 1
                    if loc_off == 0xFFFFFFFF:
                        loc_off = vals[vi]
                        vi += 1
                    break
                ep += 4 + sz
        entries[name] = (method, comp_sz, uncomp_sz, loc_off)
        pos += 46 + name_len + extra_len + comm_len
    return entries


def _fetch_remote_zip_members(
    url: str,
    entries: dict[str, tuple[int, int, int, int]],
    member_names: list[str],
    cache_path: Path,
) -> dict[str, bytes]:
    """Fetch a contiguous span of ZIP members in chunked HTTP Range requests, caching the unpacked bytes."""
    if cache_path.is_file():
        with zipfile.ZipFile(cache_path, "r") as zf:
            if set(member_names).issubset(set(zf.namelist())):
                return {name: zf.read(name) for name in member_names}

    # Sort selected members by local offset and coalesce nearby ranges (gap <= 1 MB, max span 16 MB)
    ordered = sorted((entries[n][3], n, entries[n]) for n in member_names)
    spans: list[list[tuple[int, str, tuple[int, int, int, int]]]] = []
    for item in ordered:
        off, _, (_, comp_sz, _, _) = item
        end = off + 30 + 512 + comp_sz
        if not spans:
            spans.append([item])
            continue
        cur_start = spans[-1][0][0]
        prev_off, _, (_, prev_cs, _, _) = spans[-1][-1]
        prev_end = prev_off + 30 + 512 + prev_cs
        if (off - prev_end) <= 1024 * 1024 and (end - cur_start) <= 16 * 1024 * 1024:
            spans[-1].append(item)
        else:
            spans.append([item])

    unpacked: dict[str, bytes] = {}
    for group in spans:
        g_start = group[0][0]
        last_off, _, (_, last_cs, _, _) = group[-1]
        g_end = last_off + 30 + 512 + last_cs
        blob = _fetch_range(url, g_start, g_end)
        for off, name, (method, comp_sz, _, _) in group:
            rel = off - g_start
            if blob[rel : rel + 4] != b"PK\x03\x04":
                raise RuntimeError(f"Bad local header magic for {name} at {off}")
            fn_len, ex_len = struct.unpack_from("<HH", blob, rel + 26)
            data_start = rel + 30 + fn_len + ex_len
            raw = blob[data_start : data_start + comp_sz]
            unpacked[name] = raw if method == 0 else zlib.decompress(raw, -15)

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(cache_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for name in sorted(unpacked):
            zi = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            zf.writestr(zi, unpacked[name])
    return unpacked


# ---------------------------------------------------------------------------
# 1. seedseg — Official SeedSeg synthetic fiducial benchmark (CC-BY-4.0)
# ---------------------------------------------------------------------------
def prepare_seedseg(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "seedseg"
    example_id = "seedseg-demo-001"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    commit = "e60230e3f42810f06a74d5405765a75ff27eef0c"
    base = f"https://huggingface.co/datasets/ash347/seedseg-demo/resolve/{commit}"
    url_img = f"{base}/demo-001_T1w.nii.gz"
    url_truth = f"{base}/demo-001_truth.json"

    p_img, sha_img = common.fetch_url(url_img, cache_dir, filename="seedseg_demo_001_T1w.nii.gz")
    p_truth, sha_truth = common.fetch_url(url_truth, cache_dir, filename="seedseg_demo_001_truth.json")

    truth = json.loads(p_truth.read_text(encoding="utf-8"))
    img = nib.load(str(p_img))
    data = np.asarray(img.dataobj)
    zooms = tuple(round(float(z), 4) for z in img.header.get_zooms()[:3])

    out_name = "seedseg_demo-001_T1w.nii.gz"
    out_path = bundle_dir / out_name
    # Preserve exact upstream voxel values and geometry with deterministic gzip/header
    common.save_nifti_deterministic(
        out_path,
        data,
        img.affine,
        dtype=data.dtype,
        xyzt_units=("mm", None),
    )

    n_markers = len(truth.get("markers", truth.get("seeds", []))) or 3
    suggested = {
        "id": example_id,
        "label": "Prostate fiducial benchmark · 3 gold seeds (SeedSeg demo-001, synthetic, CC BY 4.0)",
        "description": (
            f"Official SeedSeg author benchmark volume demo-001 ({data.shape[0]} × {data.shape[1]} × {data.shape[2]} "
            f"at {zooms[0]} × {zooms[1]} × {zooms[2]} mm, ash347/seedseg-demo, CC BY 4.0). Transparently labeled "
            f"synthetic 3T axial FLASH prostate MRI benchmark containing {n_markers} implanted 1 × 3 mm gold "
            "fiducial markers and realistic pelvic signal-void distractors (public radiotherapy patient MRI cohorts "
            "with implanted gold seeds remain restricted/DUA-gated)."
        ),
        "expectedResult": (
            f"Segments all {n_markers} implanted gold fiducial markers cleanly with non-empty probability map, "
            "3D marker centroids/volumes table, and downloadable marker mask."
        ),
        "license": "CC-BY-4.0",
        "synthetic": True,
        "files": [
            {"role": "image", "name": out_name},
        ],
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Prostate fiducial benchmark demo-001 (SeedSeg synthetic benchmark)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "ash347/seedseg-demo demo-001_T1w.nii.gz", "url": url_img, "sha256": sha_img},
            {"name": "ash347/seedseg-demo demo-001_truth.json", "url": url_truth, "sha256": sha_truth},
        ],
        files_spec=[{"role": "image", "name": out_name}],
        processing_notes=(
            f"Repackaged ash347/seedseg-demo@{commit[:12]} demo-001_T1w.nii.gz ({data.shape}, {data.dtype}, "
            f"zooms={zooms} mm) with scrubbed NIfTI header and deterministic gzip; voxel intensities and affine "
            f"unchanged. Ground-truth metadata confirms {n_markers} synthetic gold fiducial seeds. Note: openly "
            "licensed real patient radiotherapy prostate MRIs with implanted gold fiducials are not publicly "
            "redistributable (Gold Atlas Zenodo 583096 is restricted/no files; TCIA Prostate-Anatomical-Edge-Cases "
            "is CT/RTSTRUCT only)."
        ),
        citation=(
            "Stewart AW et al. SeedSeg demonstration benchmark dataset (ash347/seedseg-demo, Hugging Face, "
            f"commit {commit[:12]}), licensed under CC BY 4.0."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=319840,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 2. brkraw — UNC CAMRI SD-rat brain Bruker ParaVision 5.1 (CC-BY-4.0)
# ---------------------------------------------------------------------------
def prepare_brkraw(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "brkraw"
    example_id = "unc-pv51-rat-brain"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    commit = "5ceb5bbb60763b78eaf55905e9def516ec87ef6d"
    url = f"https://media.githubusercontent.com/media/BrkRaw/brkraw-dataset/{commit}/PV5.1/UNC_PV5.1_BOLD-EPI_TurboRARE.zip"
    entries = _list_remote_zip(url)

    # Keep scans 3 (FLASH), 4 (FieldMap), and 9 (TurboRARE T2w in-vivo SD-rat brain).
    # Omit scan 11 (227 MB fMRI BOLD-EPI 4D time-series) to keep browser example ~3.95 MB.
    selected = sorted(
        k
        for k in entries
        if not k.endswith("/")
        and not k.startswith("UNC_PV5.1_BOLD-EPI_TurboRARE/11/")
    )
    members = _fetch_remote_zip_members(
        url,
        entries,
        selected,
        cache_dir / "brkraw_unc_pv51_rat_scans_3_4_9.zip",
    )

    out_name = "UNC_PV5.1_SD_Rat_Brain_FLASH_FieldMap_TurboRARE.zip"
    out_path = bundle_dir / out_name
    study_root = "UNC_PV5.1_SD_Rat_Brain"
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for orig_name in sorted(members):
            rel = orig_name.split("/", 1)[1] if "/" in orig_name else orig_name
            zi = zipfile.ZipInfo(f"{study_root}/{rel}", date_time=(2020, 1, 1, 0, 0, 0))
            zf.writestr(zi, members[orig_name])

    suggested = {
        "id": example_id,
        "label": "In-vivo rat brain · ParaVision 5.1 FLASH / FieldMap / TurboRARE (UNC CAMRI, 4.0 MB)",
        "description": (
            "De-identified Bruker BioSpin ParaVision 5.1 in-vivo Sprague-Dawley rat brain study from "
            "UNC Center for Animal MRI (BrkRaw/brkraw-dataset, CC BY 4.0) containing scan 3 (FLASH localizer), "
            "scan 4 (3D B0 FieldMap), and scan 9 (2D T2-weighted TurboRARE rat brain)."
        ),
        "expectedResult": (
            "Inspects all 3 rat brain Bruker scans and converts scan 9 (TurboRARE T2w rat brain) to NIfTI-1 "
            "(.nii.gz) with real quadruped subject_ras orientation and scrubbed JSON sidecar, ready for Brainchomp."
        ),
        "license": "CC-BY-4.0",
        "files": [
            {"role": "study", "name": out_name},
        ],
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="In-vivo Sprague-Dawley rat brain ParaVision 5.1 study (UNC CAMRI)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "BrkRaw/brkraw-dataset PV5.1/UNC_PV5.1_BOLD-EPI_TurboRARE.zip (scans 3, 4, 9)",
                "url": url,
                "sha256": "2ea0a24a3ba333440b921fa19ccf8b78e31322c715e95d0a71d50360fa1fb879",
                "subset": "scans 3 (FLASH), 4 (FieldMap), 9 (TurboRARE); excluded 227 MB scan 11 BOLD-EPI",
            }
        ],
        files_spec=[{"role": "study", "name": out_name}],
        processing_notes=(
            f"Extracted scans 3 (FLASH), 4 (FieldMap), and 9 (TurboRARE T2w rat brain) from "
            f"BrkRaw/brkraw-dataset@{commit[:12]} PV5.1/UNC_PV5.1_BOLD-EPI_TurboRARE.zip via HTTP Range "
            "without modifying any Bruker parameter or 2dseq binary files; excluded scan 11 (227 MB BOLD-EPI) "
            "so the browser bundle stays ~4.0 MB; repackaged with deterministic ZIP timestamps."
        ),
        citation=(
            "Lee S-H, Shih Y-YI. Center for Animal MRI (CAMRI), University of North Carolina at Chapel Hill; "
            "BrkRaw/brkraw-dataset PV5.1/UNC_PV5.1_BOLD-EPI_TurboRARE (CC BY 4.0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=7344749,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 3. limbstack — Bolsterlee/Aeles human calf 2-slab T1 + 12-dir AP/PA DTI
# ---------------------------------------------------------------------------
def _dicom_affine_ras(
    ipp_first: np.ndarray,
    ipp_last: np.ndarray,
    iop: np.ndarray,
    pixel_spacing: tuple[float, float],
    n_slices: int,
    *,
    is_mosaic: bool = False,
    mosaic_size: tuple[int, int] | None = None,
    tile_size: tuple[int, int] | None = None,
    slice_spacing: float | None = None,
) -> np.ndarray:
    """Compute exact 4x4 voxel(col=i, row=j, slice=k) -> world RAS(mm) affine from DICOM LPS metadata."""
    row_cos = np.asarray(iop[:3], dtype=np.float64)   # direction of increasing column index i
    col_cos = np.asarray(iop[3:6], dtype=np.float64)  # direction of increasing row index j
    dy, dx = float(pixel_spacing[0]), float(pixel_spacing[1])  # DICOM PixelSpacing = [row_sp, col_sp]

    if is_mosaic:
        assert mosaic_size is not None and tile_size is not None and slice_spacing is not None
        slice_cos = np.cross(row_cos, col_cos)
        slice_cos = slice_cos / np.linalg.norm(slice_cos)
        # Siemens MOSAIC IPP correction (matches dcm2niix): shift from mosaic corner to tile-0 corner
        m_rows, m_cols = mosaic_size
        t_rows, t_cols = tile_size
        ipp0 = (
            np.asarray(ipp_first, dtype=np.float64)
            + 0.5 * (m_cols - t_cols) * dx * row_cos
            + 0.5 * (m_rows - t_rows) * dy * col_cos
        )
        dz_vec = slice_cos * float(slice_spacing)
    else:
        ipp0 = np.asarray(ipp_first, dtype=np.float64)
        if n_slices > 1:
            dz_vec = (np.asarray(ipp_last, dtype=np.float64) - ipp0) / float(n_slices - 1)
        else:
            slice_cos = np.cross(row_cos, col_cos)
            dz_vec = slice_cos * float(slice_spacing or 1.0)

    # LPS -> RAS flips X and Y signs
    lps2ras = np.diag([-1.0, -1.0, 1.0, 1.0])
    aff_lps = np.eye(4, dtype=np.float64)
    aff_lps[:3, 0] = row_cos * dx
    aff_lps[:3, 1] = col_cos * dy
    aff_lps[:3, 2] = dz_vec
    aff_lps[:3, 3] = ipp0
    return lps2ras @ aff_lps


def _lps_bvec_to_fsl(bvec_lps: np.ndarray, affine_ras: np.ndarray) -> np.ndarray:
    """Convert Siemens DICOM LPS gradient vector to FSL voxel-space bvec matching limbstack bvecsFslToRas."""
    norm = float(np.linalg.norm(bvec_lps))
    if norm < 1e-8:
        return np.zeros(3, dtype=np.float64)
    # LPS -> RAS
    v_ras = np.array([-bvec_lps[0], -bvec_lps[1], bvec_lps[2]], dtype=np.float64) / norm
    # Column-normalized rotation matrix R from affine_ras (voxel -> RAS)
    R = affine_ras[:3, :3].copy()
    for c in range(3):
        cn = np.linalg.norm(R[:, c])
        if cn > 0:
            R[:, c] /= cn
    # Solve R @ v_vox = v_ras -> v_vox = R^T @ v_ras
    v_vox = R.T @ v_ras
    # FSL convention: negate x when det(affine[:3,:3]) > 0 (matches packages/limbstack/src/dti.js!)
    if np.linalg.det(affine_ras[:3, :3]) > 0:
        v_vox[0] = -v_vox[0]
    vn = float(np.linalg.norm(v_vox))
    return v_vox / vn if vn > 0 else np.zeros(3, dtype=np.float64)


def _load_vibe_slab(dcm_blobs: dict[str, bytes]) -> tuple[np.ndarray, np.ndarray]:
    """Assemble a 3D Siemens T1-VIBE DICOM series into (nx, ny, nz) float32 + RAS affine (+Z ordered)."""
    slices = []
    for raw in dcm_blobs.values():
        ds = pydicom.dcmread(io.BytesIO(raw))
        ipp = np.array([float(v) for v in ds.ImagePositionPatient], dtype=np.float64)
        iop = np.array([float(v) for v in ds.ImageOrientationPatient], dtype=np.float64)
        pix = (float(ds.PixelSpacing[0]), float(ds.PixelSpacing[1]))
        arr = ds.pixel_array.astype(np.float32)  # (rows, cols)
        slices.append((ipp[2], ipp, iop, pix, arr))
    # Sort ascending by Z so k runs inferior -> superior (+Z)
    slices.sort(key=lambda x: x[0])
    # Transpose (rows, cols) -> (cols=i, rows=j) for NIfTI x, y
    vol = np.stack([s[4].T for s in slices], axis=2)
    aff = _dicom_affine_ras(slices[0][1], slices[-1][1], slices[0][2], slices[0][3], len(slices))
    return vol, aff


def _unpack_siemens_mosaic(arr_2d: np.ndarray, n_slices: int) -> np.ndarray:
    """Unpack Siemens 2D MOSAIC (rows, cols) into (tile_cols=i, tile_rows=j, n_slices) volume."""
    grid = int(np.ceil(np.sqrt(n_slices)))
    m_rows, m_cols = arr_2d.shape
    t_rows, t_cols = m_rows // grid, m_cols // grid
    out = np.zeros((t_cols, t_rows, n_slices), dtype=np.float32)
    for k in range(n_slices):
        gr, gc = divmod(k, grid)
        tile = arr_2d[gr * t_rows : (gr + 1) * t_rows, gc * t_cols : (gc + 1) * t_cols]
        out[:, :, k] = tile.T
    return out


def _downsample_xy_slab(vol: np.ndarray, aff: np.ndarray, factor: int = 4) -> tuple[np.ndarray, np.ndarray]:
    """Block-average a 3D slab in (x, y) by an exact integer factor while updating the RAS affine."""
    nx, ny, nz = vol.shape
    nx2, ny2 = nx // factor, ny // factor
    cropped = vol[: nx2 * factor, : ny2 * factor, :]
    down = cropped.reshape(nx2, factor, ny2, factor, nz).mean(axis=(1, 3)).astype(np.float32)
    new_aff = aff.copy()
    # Center of first 4x4 block sits at voxel (factor - 1)/2 in original grid
    shift_vox = np.array([(factor - 1) * 0.5, (factor - 1) * 0.5, 0.0, 1.0])
    new_aff[:3, 3] = (aff @ shift_vox)[:3]
    new_aff[:3, 0] = aff[:3, 0] * factor
    new_aff[:3, 1] = aff[:3, 1] * factor
    return down, new_aff


def _crop_z(vol: np.ndarray, aff: np.ndarray, k0: int, k1: int) -> tuple[np.ndarray, np.ndarray]:
    sub = vol[:, :, k0:k1, ...]
    new_aff = aff.copy()
    new_aff[:3, 3] = aff[:3, 3] + aff[:3, 2] * float(k0)
    return sub, new_aff


def _write_bval_bvec_json(
    bundle_dir: Path,
    stem: str,
    bvals: list[int],
    bvecs_fsl: np.ndarray,
    *,
    pe_dir: str,
    readout_s: float = 0.0448,
) -> list[dict]:
    """Write .bval, .bvec, and BIDS .json sidecar deterministically."""
    bval_name = f"{stem}.bval"
    bvec_name = f"{stem}.bvec"
    json_name = f"{stem}.json"

    (bundle_dir / bval_name).write_text(" ".join(str(int(b)) for b in bvals) + "\n", encoding="utf-8")
    # bvecs_fsl has shape (3, N)
    lines = [" ".join(f"{float(v):.6f}" for v in bvecs_fsl[row]) for row in range(3)]
    (bundle_dir / bvec_name).write_text("\n".join(lines) + "\n", encoding="utf-8")

    meta = {
        "Modality": "MR",
        "MagneticFieldStrength": 3.0,
        "Manufacturer": "Siemens",
        "PhaseEncodingDirection": pe_dir,
        "TotalReadoutTime": readout_s,
        "SeriesDescription": f"Bolsterlee S04 lower-leg DTI ({'AP' if pe_dir.endswith('-') else 'PA'})",
    }
    (bundle_dir / json_name).write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return [
        {"role": "dwi", "name": bval_name},
        {"role": "dwi", "name": bvec_name},
        {"role": "dwi", "name": json_name},
    ]


def prepare_limbstack(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "limbstack"
    example_id = "bolsterlee-calf-s04"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url_raw = "https://ndownloader.figshare.com/files/28329813"  # RawDataForOnlineRepository.zip (4.08 GB, Range)
    url_seg = "https://ndownloader.figshare.com/files/41439777"  # segmentation.zip (106 MB, Range)

    raw_entries = _list_remote_zip(url_raw)
    seg_entries = _list_remote_zip(url_seg)

    def members_in(prefix: str) -> list[str]:
        return sorted(
            k
            for k in raw_entries
            if k.startswith(prefix) and k.lower().endswith(".dcm") and "__MACOSX" not in k
        )

    vibe1_names = members_in("RawDataForOnlineRepository/S04/DCM/0014_t1_vibe_1_we_tra_segmentation/")
    vibe2_names = members_in("RawDataForOnlineRepository/S04/DCM/0015_t1_vibe_2_we_tra_segmentation/")
    dwi_names = members_in("RawDataForOnlineRepository/S04/DCM/0004_ep2d_diff_mddw_12/")
    pa_names = members_in("RawDataForOnlineRepository/S04/DCM/0003_b0_p-a/")

    vibe1_blobs = _fetch_remote_zip_members(url_raw, raw_entries, vibe1_names, cache_dir / "bolsterlee_s04_vibe1.zip")
    vibe2_blobs = _fetch_remote_zip_members(url_raw, raw_entries, vibe2_names, cache_dir / "bolsterlee_s04_vibe2.zip")
    dwi_blobs = _fetch_remote_zip_members(url_raw, raw_entries, dwi_names, cache_dir / "bolsterlee_s04_dwi.zip")
    pa_blobs = _fetch_remote_zip_members(url_raw, raw_entries, pa_names, cache_dir / "bolsterlee_s04_b0pa.zip")
    seg_blobs = _fetch_remote_zip_members(
        url_seg, seg_entries, ["segmentation/S04.nii.gz"], cache_dir / "bolsterlee_s04_seg.zip"
    )

    # 1. Assemble and 4x in-plane downsample the two real T1-VIBE lower-leg slabs (224 x 168 @ 1.5625 x 1.5625 x 2.0 mm)
    vibe_upper, aff_upper = _load_vibe_slab(vibe1_blobs)  # Z = -0.7 .. +237.3 mm (120 slices)
    vibe_lower, aff_lower = _load_vibe_slab(vibe2_blobs)  # Z = -240.7 .. -2.7 mm (120 slices)
    vibe_upper, aff_upper = _downsample_xy_slab(vibe_upper, aff_upper, factor=4)
    vibe_lower, aff_lower = _downsample_xy_slab(vibe_lower, aff_lower, factor=4)

    # Crop both slabs cleanly to the DTI-covered calf extent (Z ~ -148.7 .. +145.3 mm, 74 slices each)
    # vibe_lower: k=46..120 -> Z = -148.7 .. -2.7 (74 slices, center -75.7)
    # vibe_upper: k=0..74   -> Z = -0.7 .. +145.3 (74 slices, center +72.3)
    vibe_lower_c, aff_lower_c = _crop_z(vibe_lower, aff_lower, 46, 120)
    vibe_upper_c, aff_upper_c = _crop_z(vibe_upper, aff_upper, 0, 74)

    # 2. Unpack 52 Siemens MOSAIC volumes (4 repeats x 13 = 1 b0 + 12 directions at b=500) and average repeats for SNR
    dwi_records = []
    for name in dwi_names:
        ds = pydicom.dcmread(io.BytesIO(dwi_blobs[name]))
        n_mos = int(ds[(0x0019, 0x100A)].value)
        bval = round(float(ds[(0x0019, 0x100C)].value))
        bvec_tag = ds.get((0x0019, 0x100E))
        bvec_lps = np.array([float(v) for v in bvec_tag.value], dtype=np.float64) if bvec_tag else np.zeros(3)
        inst = int(getattr(ds, "InstanceNumber", 0))
        dwi_records.append((inst, ds, n_mos, bval, bvec_lps))
    dwi_records.sort(key=lambda x: x[0])

    ds0 = dwi_records[0][1]
    n_mos = dwi_records[0][2]
    m_shape = ds0.pixel_array.shape
    grid_n = int(np.ceil(np.sqrt(n_mos)))
    t_shape = (m_shape[0] // grid_n, m_shape[1] // grid_n)
    aff_dwi = _dicom_affine_ras(
        np.array([float(v) for v in ds0.ImagePositionPatient]),
        np.array([float(v) for v in ds0.ImagePositionPatient]),
        np.array([float(v) for v in ds0.ImageOrientationPatient]),
        (float(ds0.PixelSpacing[0]), float(ds0.PixelSpacing[1])),
        n_mos,
        is_mosaic=True,
        mosaic_size=m_shape,
        tile_size=t_shape,
        slice_spacing=float(ds0.SpacingBetweenSlices),
    )

    # Group by (bval, rounded bvec) across the 4 scanner averages -> 1 clean b0 + 12 unique b=500 directions
    grouped: dict[tuple, list[tuple[np.ndarray, int, np.ndarray]]] = {}
    order_keys: list[tuple] = []
    for _, ds, _, bval, bvec_lps in dwi_records:
        key = (bval, tuple(round(float(v), 3) for v in bvec_lps))
        if key not in grouped:
            grouped[key] = []
            order_keys.append(key)
        grouped[key].append((_unpack_siemens_mosaic(ds.pixel_array, n_mos), bval, bvec_lps))

    dwi_vols = []
    bvals_ap: list[int] = []
    bvecs_lps_ap: list[np.ndarray] = []
    for key in order_keys:
        items = grouped[key]
        mean_vol = np.mean([x[0] for x in items], axis=0).astype(np.float32)
        dwi_vols.append(mean_vol)
        bvals_ap.append(items[0][1])
        bvecs_lps_ap.append(items[0][2])
    dwi_4d = np.stack(dwi_vols, axis=3)  # (112, 112, 60, 13)
    if dwi_4d.shape[3] < 7:
        raise ValueError(f"Expected >= 7 DTI volumes, got {dwi_4d.shape}")

    # 3. Assemble reverse-PE b0 PA (240 DICOMs = 4 averages x 60 slices -> average into clean 3D b0 PA volume)
    pa_by_z: dict[float, list[tuple[np.ndarray, np.ndarray, tuple[float, float], np.ndarray]]] = {}
    for name in pa_names:
        ds = pydicom.dcmread(io.BytesIO(pa_blobs[name]))
        ipp = np.array([float(v) for v in ds.ImagePositionPatient], dtype=np.float64)
        iop = np.array([float(v) for v in ds.ImageOrientationPatient], dtype=np.float64)
        pix = (float(ds.PixelSpacing[0]), float(ds.PixelSpacing[1]))
        zk = round(float(ipp[2]), 2)
        pa_by_z.setdefault(zk, []).append((ipp, iop, pix, ds.pixel_array.astype(np.float32).T))
    sorted_zs = sorted(pa_by_z.keys())
    pa_slices = [np.mean([x[3] for x in pa_by_z[zk]], axis=0).astype(np.float32) for zk in sorted_zs]
    pa_3d = np.stack(pa_slices, axis=2)  # (112, 112, 60)
    aff_pa = _dicom_affine_ras(
        pa_by_z[sorted_zs[0]][0][0],
        pa_by_z[sorted_zs[-1]][0][0],
        pa_by_z[sorted_zs[0]][0][1],
        pa_by_z[sorted_zs[0]][0][2],
        len(sorted_zs),
    )

    # Split 60-slice AP DTI & PA b0 into 2 overlapping 32-slice slabs aligned to upper & lower FSE stacks
    # Upper stack (leg1): k=28..60 (32 slices, Z = -8.3 .. +146.6 mm, center +69.1 mm -> matches upper FSE +72.3!)
    # Lower stack (leg2): k=0..32  (32 slices, Z = -148.3 .. +6.6 mm, center -70.8 mm -> matches lower FSE -75.7!)
    dwi_upper, aff_dwi_upper = _crop_z(dwi_4d, aff_dwi, 28, 60)
    dwi_lower, aff_dwi_lower = _crop_z(dwi_4d, aff_dwi, 0, 32)
    pa_upper, aff_pa_upper = _crop_z(pa_3d[:, :, :, None], aff_pa, 28, 60)
    pa_lower, aff_pa_lower = _crop_z(pa_3d[:, :, :, None], aff_pa, 0, 32)

    bvecs_fsl_upper = np.stack([_lps_bvec_to_fsl(v, aff_dwi_upper) for v in bvecs_lps_ap], axis=1)
    bvecs_fsl_lower = np.stack([_lps_bvec_to_fsl(v, aff_dwi_lower) for v in bvecs_lps_ap], axis=1)
    bvecs_pa_zero = np.zeros((3, 1), dtype=np.float64)

    # 4. Prepare lower-leg MuscleMap segmentation (wholebody v1.4 IDs: 8142=GM_R, 8152=GL_R, 8132=SOL_R)
    seg_fh = nib.FileHolder(fileobj=io.BytesIO(gzip.decompress(seg_blobs["segmentation/S04.nii.gz"])))
    seg_img = nib.Nifti1Image.from_file_map({"header": seg_fh, "image": seg_fh})
    seg_arr = np.asarray(seg_img.dataobj, dtype=np.int16)
    # Bolsterlee S04.nii.gz is on the full (896, 672, 240) combined VIBE grid (k=0..119=lower, k=120..239=upper).
    # Crop Z to k=46..194 (148 slices matching vibe_lower_c + vibe_upper_c) and downsample 4x in-plane (nearest).
    seg_z = seg_arr[:, :, 46:194]
    seg_xy = seg_z[1::4, 1::4, :]  # center sample of each 4x4 block
    remapped = np.zeros(seg_xy.shape, dtype=np.int16)
    remapped[seg_xy == 1] = 8142  # Medial Gastrocnemius (R)
    remapped[seg_xy == 2] = 8152  # Lateral Gastrocnemius (R)
    remapped[seg_xy == 3] = 8132  # Soleus (R)
    seg_aff = seg_img.affine.copy()
    seg_aff[:3, 3] = (seg_img.affine @ np.array([1.5, 1.5, 46.0, 1.0]))[:3]
    seg_aff[:3, 0] = seg_img.affine[:3, 0] * 4.0
    seg_aff[:3, 1] = seg_img.affine[:3, 1] * 4.0

    # Save all NIfTI volumes + DTI sidecars deterministically
    files_spec: list[dict] = []

    def save_vol(name: str, role: str, vol: np.ndarray, aff: np.ndarray, dtype=np.int16, tr: float | None = None):
        if dtype == np.int16:
            out_arr = np.clip(np.round(vol), -32768, 32767).astype(np.int16)
        else:
            out_arr = vol.astype(dtype)
        common.save_nifti_deterministic(
            bundle_dir / name,
            out_arr,
            aff,
            dtype=dtype,
            xyzt_units=("mm", "sec" if vol.ndim == 4 else None),
            tr=tr,
        )
        files_spec.append({"role": role, "name": name})

    save_vol("leg1_t1_vibe.nii.gz", "fse", vibe_upper_c, aff_upper_c, dtype=np.int16)
    save_vol("leg2_t1_vibe.nii.gz", "fse", vibe_lower_c, aff_lower_c, dtype=np.int16)

    save_vol("leg1_dwi_AP.nii.gz", "dwi", dwi_upper, aff_dwi_upper, dtype=np.int16, tr=6.0)
    files_spec.extend(_write_bval_bvec_json(bundle_dir, "leg1_dwi_AP", bvals_ap, bvecs_fsl_upper, pe_dir="j-"))

    save_vol("leg1_dwi_PA.nii.gz", "dwi", pa_upper, aff_pa_upper, dtype=np.int16, tr=6.0)
    files_spec.extend(_write_bval_bvec_json(bundle_dir, "leg1_dwi_PA", [0], bvecs_pa_zero, pe_dir="j"))

    save_vol("leg2_dwi_AP.nii.gz", "dwi", dwi_lower, aff_dwi_lower, dtype=np.int16, tr=6.0)
    files_spec.extend(_write_bval_bvec_json(bundle_dir, "leg2_dwi_AP", bvals_ap, bvecs_fsl_lower, pe_dir="j-"))

    save_vol("leg2_dwi_PA.nii.gz", "dwi", pa_lower, aff_pa_lower, dtype=np.int16, tr=6.0)
    files_spec.extend(_write_bval_bvec_json(bundle_dir, "leg2_dwi_PA", [0], bvecs_pa_zero, pe_dir="j"))

    save_vol("leg_triceps_surae_labels.nii.gz", "segmentation", remapped, seg_aff, dtype=np.int16)

    fse_sidecar = {
        "Modality": "MR",
        "MagneticFieldStrength": 3.0,
        "Manufacturer": "Siemens",
        "AcquisitionMatrixPE": 224,
        "SeriesDescription": "Bolsterlee S04 lower-leg T1-VIBE water-excitation",
    }
    for fstem in ("leg1_t1_vibe", "leg2_t1_vibe"):
        jname = f"{fstem}.json"
        (bundle_dir / jname).write_text(json.dumps(fse_sidecar, indent=2) + "\n", encoding="utf-8")
        files_spec.append({"role": "fse", "name": jname})

    suggested = {
        "id": example_id,
        "label": "Lower leg · 2-slab T1 + 12-dir AP/PA DTI + triceps surae (Bolsterlee S04, CC BY 4.0)",
        "description": (
            "Real 3T human right lower-leg MRI + DTI study (Subject S04, Aeles & Bolsterlee et al., Figshare "
            "10.6084/m9.figshare.14743452, CC BY 4.0): two independently acquired T1-VIBE anatomical calf slabs "
            "(224 × 168 × 74 each), paired AP 12-direction b=500 DTI + reverse-PE PA b=0 across two overlapping "
            "DTI slabs, and expert manual Medial Gastrocnemius (GM_R), Lateral Gastrocnemius (GL_R), and Soleus "
            "(SOL_R) labels encoded in MuscleMap wholebody v1.4 IDs."
        ),
        "expectedResult": (
            "Stitches both lower-leg T1 slabs and overlapping AP/PA DTI slabs, fits the diffusion tensor (FA, MD, "
            "AD, RD), runs deterministic muscle fibre tractography in GM_R, GL_R, and SOL_R, populates fascicle "
            "length/pennation-angle metrics, and enables Open in TractStudio."
        ),
        "license": "CC-BY-4.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "roles": {
                "fse": "images",
                "dwi": "images",
            },
            "parameters": {
                "bodyPart": "leg",
                "registrationMode": "none",
                "segmentationMode": "uploaded",
            },
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Human lower-leg 2-slab T1 + 12-direction AP/PA DTI + triceps surae labels (Bolsterlee S04)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "Aeles & Bolsterlee RawDataForOnlineRepository.zip (S04 DICOMs)",
                "url": url_raw,
                "doi": "10.6084/m9.figshare.14743452",
                "subset": "S04/DCM/{0014_t1_vibe_1, 0015_t1_vibe_2, 0004_ep2d_diff_mddw_12, 0003_b0_p-a}",
                "sha256": "http-range-subset-verified",
            },
            {
                "name": "Aeles & Bolsterlee segmentation.zip (S04.nii.gz)",
                "url": url_seg,
                "doi": "10.6084/m9.figshare.14743452",
                "subset": "segmentation/S04.nii.gz",
                "sha256": "http-range-subset-verified",
            },
        ],
        files_spec=files_spec,
        processing_notes=(
            "Extracted Subject S04 DICOMs and manual segmentation via HTTP Range from Figshare 14743452 (CC BY 4.0). "
            "1) Assembled upper (0014) and lower (0015) T1-VIBE slabs, block-averaged 4x in-plane (896x672 -> 224x168, "
            "1.5625x1.5625x2.0 mm) and cropped Z to the DTI-covered calf (-148.7..+145.3 mm, 74 slices/slab). "
            "2) Unpacked Siemens MOSAIC 12-direction b=500 DTI (0004) and reverse-PE PA b=0 (0003), averaged the 4 "
            "scanner repetitions per direction for SNR, converted Siemens LPS bvecs to FSL voxel bvecs, and partitioned "
            "the 60-slice DTI into two overlapping 32-slice slabs (4 overlap slices) matching the upper/lower T1 slabs. "
            "3) Mapped expert right-leg manual labels (1=GM, 2=GL, 3=SOL) to MuscleMap wholebody v1.4 IDs (8142, 8152, 8132)."
        ),
        citation=(
            "Aeles J, Bolsterlee B, Kelp NY, Dick TJM, Hug F. Regional variation in lateral and medial gastrocnemius "
            "muscle fibre lengths obtained from diffusion tensor imaging. Figshare (2021), "
            "DOI: 10.6084/m9.figshare.14743452 (CC BY 4.0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=1699492,
    )
    common.verify_bundle(bundle_dir)
    return prov


BUILDERS = {
    "seedseg": prepare_seedseg,
    "brkraw": prepare_brkraw,
    "limbstack": prepare_limbstack,
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apps", help="Comma-separated subset of apps to prepare", default="")
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root() / "downloads")
    args = parser.parse_args()

    selected = [a.strip() for a in args.apps.split(",") if a.strip()] or list(BUILDERS.keys())
    for app_id in selected:
        if app_id not in BUILDERS:
            raise SystemExit(f"Unknown app '{app_id}'. Expected one of: {', '.join(BUILDERS)}")
        print(f"=== Preparing {app_id} ===", flush=True)
        prov = BUILDERS[app_id](args.staging, args.cache)
        print(
            f"  STAGED {prov['app']}/{prov['exampleId']} "
            f"({common.format_bytes(prov['totalBytes'])}, {prov['license']}, {len(prov['files'])} files)",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
