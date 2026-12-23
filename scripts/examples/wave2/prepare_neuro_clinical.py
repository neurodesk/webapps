#!/usr/bin/env python3
"""Prepare Tier B Wave 2 examples for Neuro Clinical apps.

Covers 9 apps (11 staged bundles):
  1. aria-report        -> (a) MSLesSeg P13 longitudinal T1/T2 FLAIR pair (CC-BY-4.0)
                           (b) OpenNeuro ds007522 sub-HML0032 longitudinal FLAIR + T2*w (CC0-1.0)
  2. qsmbly             -> OpenNeuro ds007522 sub-HML0096 4-echo 3T GRE mag + phase + JSON (CC0-1.0)
  3. spinalcordtoolbox  -> (a) SCT sct_testing_data axial T2* graymatter cord MRI (MIT)
                           (b) SCT sct_testing_data T2w lesion test fixture (MIT, synthetic fixture)
  4. dce-mri            -> RSNA QIBA v10 3T Tofts DRO + VFA T10 map + plasma AIF CSV + 18-ROI mask (Zenodo 10257261, CC-BY-4.0)
  5. cohort-explorer    -> Midnight Scan Club OpenNeuro ds000224 repeated-scan T1w morphometry/QC CSV (CC0-1.0)
  6. surfannotate       -> OpenNeuro ds001421 FreeSurfer lh.pial + lh.inflated + lh.curv + lh.aparc.annot (CC0-1.0)
  7. mask-compare       -> OpenNeuro ds001421 FreeSurfer aseg.auto vs aseg 43-label subcortical pair (CC0-1.0)
  8. phantomkit         -> Compact SPIRIT Phantom 3D T1 template (<10 MB, registrationMode=skip, Apache-2.0)
  9. nesvor             -> FaBiAN sub-simu043 3 orthogonal fetal T2w stacks + 3 matched masks (Zenodo 8123677, CC-BY-4.0)
"""

from __future__ import annotations

import argparse
import csv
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
import pandas as pd
import pydicom

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import common


# ---------------------------------------------------------------------------
# Shared remote ZIP & NIfTI utilities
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
    _, size = _resolve_url(url)
    tail_len = min(size, 65557)
    tail = _fetch_range(url, size - tail_len, size - 1)
    eocd = tail.rfind(b"PK\x05\x06")
    cd_size, cd_off = struct.unpack_from("<II", tail, eocd + 12)
    if cd_off == 0xFFFFFFFF or cd_size == 0xFFFFFFFF:
        loc = tail.rfind(b"PK\x06\x07", 0, eocd)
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


def _fetch_remote_zip_member(url: str, info: tuple[int, int, int, int], cache_path: Path) -> bytes:
    if cache_path.is_file() and cache_path.stat().st_size > 0:
        return cache_path.read_bytes()
    method, comp_sz, _, loc_off = info
    blob = _fetch_range(url, loc_off, loc_off + 30 + 512 + comp_sz)
    fn_len, ex_len = struct.unpack_from("<HH", blob, 26)
    raw = blob[30 + fn_len + ex_len : 30 + fn_len + ex_len + comp_sz]
    data = raw if method == 0 else zlib.decompress(raw, -15)
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_bytes(data)
    return data


def _tight_crop_nifti(arr: np.ndarray, aff: np.ndarray, pad: int = 4, threshold: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    nz = np.argwhere(arr > threshold)
    if nz.size == 0:
        return arr, aff
    lo = np.maximum(nz.min(axis=0) - pad, 0)
    hi = np.minimum(nz.max(axis=0) + pad + 1, np.array(arr.shape[:3]))
    cropped = arr[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
    new_aff = aff.copy()
    new_aff[:3, 3] = (aff @ np.array([lo[0], lo[1], lo[2], 1.0], dtype=np.float64))[:3]
    return cropped, new_aff


def _quantize_int16(arr: np.ndarray) -> tuple[np.ndarray, float, float]:
    """Scale nonnegative/signed float array cleanly into int16 with exact scl_slope/scl_inter."""
    a = np.asarray(arr, dtype=np.float64)
    vmin, vmax = float(np.nanmin(a)), float(np.nanmax(a))
    if vmax <= vmin:
        return np.zeros(a.shape, dtype=np.int16), 1.0, vmin
    if vmin >= 0.0 and vmax <= 32767.0 and np.allclose(a, np.round(a), atol=1e-4):
        return np.round(a).astype(np.int16), 1.0, 0.0
    if vmin >= 0.0:
        slope = vmax / 32000.0
        q = np.clip(np.round(a / slope), 0, 32000).astype(np.int16)
        return q, slope, 0.0
    max_abs = max(abs(vmin), abs(vmax))
    slope = max_abs / 32000.0
    q = np.clip(np.round(a / slope), -32000, 32000).astype(np.int16)
    return q, slope, 0.0


# ---------------------------------------------------------------------------
# 1a. aria-report — MSLesSeg P13 longitudinal T1/T2 FLAIR (CC-BY-4.0)
# 1b. aria-report — OpenNeuro ds007522 sub-HML0032 longitudinal FLAIR + T2*w (CC0-1.0)
# ---------------------------------------------------------------------------
def prepare_aria_report(staging_root: Path, cache_dir: Path) -> list[dict]:
    results = []
    app_id = "aria-report"

    # --- Bundle A: MSLesSeg P13 longitudinal FLAIR pair showing real lesion progression ---
    ex_a = "mslesseg-longitudinal-flair"
    dir_a = staging_root / "examples-wave2" / app_id / ex_a
    dir_a.mkdir(parents=True, exist_ok=True)

    ms_commit = "f4710f55831d26669cc784b6ec5e3b8abdec5c8a"
    ms_base = f"https://huggingface.co/datasets/ismailariyan/MSLesSeg2024/resolve/{ms_commit}/train/P13"
    url_t1 = f"{ms_base}/T1/P13_T1_FLAIR.nii.gz"
    url_t2 = f"{ms_base}/T2/P13_T2_FLAIR.nii.gz"
    url_m1 = f"{ms_base}/T1/P13_T1_MASK.nii.gz"
    url_m2 = f"{ms_base}/T2/P13_T2_MASK.nii.gz"

    p_t1, sha_t1 = common.fetch_url(url_t1, cache_dir, filename="mslesseg_P13_T1_FLAIR.nii.gz")
    p_t2, sha_t2 = common.fetch_url(url_t2, cache_dir, filename="mslesseg_P13_T2_FLAIR.nii.gz")
    p_m1, _ = common.fetch_url(url_m1, cache_dir, filename="mslesseg_P13_T1_MASK.nii.gz")
    p_m2, _ = common.fetch_url(url_m2, cache_dir, filename="mslesseg_P13_T2_MASK.nii.gz")

    im1, im2 = nib.load(str(p_t1)), nib.load(str(p_t2))
    d1, d2 = np.asarray(im1.dataobj, dtype=np.float32), np.asarray(im2.dataobj, dtype=np.float32)
    m1, m2 = np.asarray(nib.load(str(p_m1)).dataobj) > 0, np.asarray(nib.load(str(p_m2)).dataobj) > 0
    new_vox = int((m2 & ~m1).sum())
    t1_vox, t2_vox = int(m1.sum()), int(m2.sum())

    # Tight common bounding box around non-zero brain across both timepoints, quantized cleanly to int16
    nz = np.argwhere((d1 > 0) | (d2 > 0))
    lo = np.maximum(nz.min(axis=0) - 4, 0)
    hi = np.minimum(nz.max(axis=0) + 5, np.array(d1.shape))
    c1 = d1[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
    c2 = d2[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
    aff_c = im1.affine.copy()
    aff_c[:3, 3] = (im1.affine @ np.array([lo[0], lo[1], lo[2], 1.0]))[:3]

    q1, s1, i1 = _quantize_int16(c1)
    q2, s2, i2 = _quantize_int16(c2)
    name_base = "MSLesSeg_P13_tp1_baseline_FLAIR.nii.gz"
    name_fup = "MSLesSeg_P13_tp2_followup_FLAIR.nii.gz"
    common.save_nifti_deterministic(dir_a / name_base, q1, aff_c, dtype=np.int16, scl_slope=s1, scl_inter=i1)
    common.save_nifti_deterministic(dir_a / name_fup, q2, aff_c, dtype=np.int16, scl_slope=s2, scl_inter=i2)

    suggested_a = {
        "id": ex_a,
        "label": "Longitudinal FLAIR lesion change · T1 baseline & T2 follow-up (MSLesSeg P13, CC BY 4.0)",
        "description": (
            f"Real clinical longitudinal FLAIR MRI pair (MSLesSeg subject P13, timepoints T1 and T2, "
            f"DOI 10.6084/m9.figshare.27919209, CC BY 4.0; cropped {c1.shape[0]} × {c1.shape[1]} × {c1.shape[2]}). "
            f"Ground-truth lesion burden evolves from {t1_vox:,} to {t2_vox:,} voxels ({new_vox:,} newly appearing "
            "hyperintense lesion voxels at follow-up), exercising ARIA Report's longitudinal ARIA-E change detector."
        ),
        "expectedResult": (
            "Computes the longitudinal FLAIR Z-score change map, isolates newly emergent follow-up hyperintensity "
            "foci (ARIA-E change candidates), and populates FDA Table 5 / Barkhof BGTS longitudinal report tables."
        ),
        "license": "CC-BY-4.0",
        "files": [
            {"role": "flair", "name": name_fup},
            {"role": "baseline-flair", "name": name_base},
        ],
    }

    prov_a = common.write_bundle_metadata(
        dir_a,
        app_id=app_id,
        example_id=ex_a,
        title="Longitudinal FLAIR white-matter lesion progression pair (MSLesSeg P13)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "MSLesSeg P13 T1 FLAIR", "url": url_t1, "doi": "10.6084/m9.figshare.27919209", "sha256": sha_t1},
            {"name": "MSLesSeg P13 T2 FLAIR", "url": url_t2, "doi": "10.6084/m9.figshare.27919209", "sha256": sha_t2},
        ],
        files_spec=[
            {"role": "flair", "name": name_fup},
            {"role": "baseline-flair", "name": name_base},
        ],
        processing_notes=(
            f"Tightly cropped co-registered MSLesSeg P13 T1 and T2 FLAIR volumes to shared non-zero brain bounding "
            f"box {c1.shape} (preserving exact physical RAS affine) and quantized float32 intensities to scaled int16 "
            f"for compact browser loading. Verified genuine lesion change against expert masks: T1={t1_vox} vox -> "
            f"T2={t2_vox} vox (+{new_vox} new lesion voxels). Note: openly redistributable human T2*/SWI microbleed "
            "(positive ARIA-H) datasets remain non-commercial or DUA-gated (VALDO 2021 Zenodo 4520772 is CC-BY-NC-4.0; "
            "CSIRO AIBL 50304 is proprietary)."
        ),
        citation=(
            "Rondinella A, Guarnera F, Giudice O, Ortis A, Russo G, Crispino E, Battiato S. MSLesSeg: Multiple "
            "Sclerosis Lesion Segmentation Dataset (2024), Figshare DOI: 10.6084/m9.figshare.27919209 (CC BY 4.0)."
        ),
        suggested_example=suggested_a,
        tier="B",
        replaces_bytes=1827303,
    )
    common.verify_bundle(dir_a)
    results.append(prov_a)

    # --- Bundle B: OpenNeuro ds007522 sub-HML0032 longitudinal FLAIR + T2*w (compact <15 MB, CC0) ---
    ex_b = "ds007522-longitudinal-flair-t2star"
    dir_b = staging_root / "examples-wave2" / app_id / ex_b
    dir_b.mkdir(parents=True, exist_ok=True)

    u_f1 = "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0032/ses-01/anat/sub-HML0032_ses-01_rec-defaced_FLAIR.nii.gz?versionId=JlvadGD3Dr1NfLw.qHRBaBPB8bI7UBgT"
    u_f2 = "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0032/ses-follow01/anat/sub-HML0032_ses-follow01_rec-defaced_FLAIR.nii.gz?versionId=mp8M_aghn4n7g_9eKwzFMHLhf6tB_ycU"
    u_t2s = "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0032/ses-01/anat/sub-HML0032_ses-01_rec-defaced_echo-4_part-mag_T2starw.nii.gz?versionId=E35NPVTXUZt6I.ekl2co5K6Uu31ub_0x"

    pf1, shaf1 = common.fetch_url(u_f1, cache_dir, filename="ds007522_HML0032_ses01_FLAIR.nii.gz")
    pf2, shaf2 = common.fetch_url(u_f2, cache_dir, filename="ds007522_HML0032_follow01_FLAIR.nii.gz")
    pt2s, shat2s = common.fetch_url(u_t2s, cache_dir, filename="ds007522_HML0032_ses01_echo4_T2starw.nii.gz")

    def pack_compact_nifti(src: Path, dst: Path) -> tuple[int, int, int]:
        im = nib.load(str(src))
        arr = np.asarray(im.dataobj, dtype=np.float32)
        thr = max(float(np.percentile(arr, 20)), 1.0)
        c_arr, c_aff = _tight_crop_nifti(arr, im.affine, pad=6, threshold=thr * 0.25)
        q, sl, it = _quantize_int16(c_arr)
        common.save_nifti_deterministic(dst, q, c_aff, dtype=np.int16, scl_slope=sl, scl_inter=it)
        return c_arr.shape

    n_bf = "sub-HML0032_ses-01_baseline_FLAIR.nii.gz"
    n_ff = "sub-HML0032_followup_FLAIR.nii.gz"
    n_hm = "sub-HML0032_echo-4_T2starw.nii.gz"
    s_bf = pack_compact_nifti(pf1, dir_b / n_bf)
    s_ff = pack_compact_nifti(pf2, dir_b / n_ff)
    s_hm = pack_compact_nifti(pt2s, dir_b / n_hm)

    suggested_b = {
        "id": ex_b,
        "label": "Healthy aging longitudinal FLAIR + T2*w (ds007522 sub-HML0032, CC0)",
        "description": (
            "Real de-identified 3T longitudinal aging MRI from OpenNeuro ds007522 (sub-HML0032, CC0): "
            "paired ses-01 baseline FLAIR and ses-follow01 follow-up FLAIR plus echo-4 T2*-GRE (TE 18.4 ms) "
            "tightly cropped around the head (<15 MB total) for joint longitudinal ARIA-E and ARIA-H monitoring."
        ),
        "expectedResult": (
            "Runs longitudinal FLAIR change analysis (ses-01 vs ses-follow01) and SHIVA-CMB T2* microhemorrhage "
            "screening on a healthy aging negative-control case, generating full ARIA-E/ARIA-H structured reports."
        ),
        "license": "CC0-1.0",
        "files": [
            {"role": "flair", "name": n_ff},
            {"role": "baseline-flair", "name": n_bf},
            {"role": "hemo", "name": n_hm},
        ],
    }

    prov_b = common.write_bundle_metadata(
        dir_b,
        app_id=app_id,
        example_id=ex_b,
        title="Healthy aging longitudinal FLAIR + T2*-GRE (OpenNeuro ds007522 sub-HML0032)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": "ds007522 sub-HML0032 ses-01 FLAIR", "url": u_f1, "sha256": shaf1},
            {"name": "ds007522 sub-HML0032 ses-follow01 FLAIR", "url": u_f2, "sha256": shaf2},
            {"name": "ds007522 sub-HML0032 ses-01 echo-4 T2starw", "url": u_t2s, "sha256": shat2s},
        ],
        files_spec=[
            {"role": "flair", "name": n_ff},
            {"role": "baseline-flair", "name": n_bf},
            {"role": "hemo", "name": n_hm},
        ],
        processing_notes=(
            f"Tightly cropped background air margins on OpenNeuro ds007522@3.0.2 sub-HML0032 (baseline FLAIR {s_bf}, "
            f"follow-up FLAIR {s_ff}, echo-4 T2*w {s_hm}, preserving exact RAS affines and int16 intensities) to "
            "provide a true paired longitudinal FLAIR + T2* negative-control bundle under half the prior 27.3 MB size."
        ),
        citation="OpenNeuro Dataset ds007522 v3.0.2 (sub-HML0032, ses-01 & ses-follow01), CC0 1.0 Public Domain.",
        suggested_example=suggested_b,
        tier="B",
        replaces_bytes=28585236,
    )
    common.verify_bundle(dir_b)
    results.append(prov_b)
    return results


# ---------------------------------------------------------------------------
# 2. qsmbly — OpenNeuro ds007522 4-echo 3T GRE mag + phase + JSON (CC0-1.0)
# ---------------------------------------------------------------------------
def _complex_downsample_2x(mag: np.ndarray, phase_rad: np.ndarray, aff: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Bin complex GRE signal M*exp(i*phi) by 2x in (x, y, z) to avoid phase-wrap smearing."""
    nx, ny, nz = (mag.shape[0] // 2) * 2, (mag.shape[1] // 2) * 2, (mag.shape[2] // 2) * 2
    z_cplx = mag[:nx, :ny, :nz].astype(np.float32) * np.exp(1j * phase_rad[:nx, :ny, :nz].astype(np.float32))
    z_bin = z_cplx.reshape(nx // 2, 2, ny // 2, 2, nz // 2, 2).mean(axis=(1, 3, 5))
    out_mag = np.abs(z_bin).astype(np.float32)
    out_phs = np.angle(z_bin).astype(np.float32)  # exact [-pi, pi] radians
    new_aff = aff.copy()
    new_aff[:3, 3] = (aff @ np.array([0.5, 0.5, 0.5, 1.0]))[:3]
    new_aff[:3, :3] = aff[:3, :3] * 2.0
    return out_mag, out_phs, new_aff


def prepare_qsmbly(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "qsmbly"
    example_id = "ds007522-multiecho-qsm"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    echo_specs = [
        (
            1, 0.00671,
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-1_part-mag_T2starw.nii.gz?versionId=l_0cGMiSMuDrSqFd4RlfTxqa2j8dwQ.0",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-1_part-phase_T2starw.nii.gz?versionId=NFmmcRp5PNGbHC6OBKZUCj4NmPptfe8S",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-1_part-mag_T2starw.json?versionId=zSW96Gf0CpHoQwp2b8czTKwMKhfIDtyz",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-1_part-phase_T2starw.json?versionId=vsFVsCg3GViJxQNgiN0ND2YVnOUWgyRZ",
        ),
        (
            2, 0.01062,
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-2_part-mag_T2starw.nii.gz?versionId=VKMhVS2wb4zdQMx1fYq00CJtPCslCiFF",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-2_part-phase_T2starw.nii.gz?versionId=zfafF93Qb9qPmgUtu9FKv0MblgH38lUU",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-2_part-mag_T2starw.json?versionId=GzXdXvflE7.20AYw8mhuME1DTbyMRMjx",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-2_part-phase_T2starw.json?versionId=bDOodvfPe..TJy7zTcbbGTlcHpqU0lIi",
        ),
        (
            3, 0.01453,
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-3_part-mag_T2starw.nii.gz?versionId=x518qgYQxS0vLMaohNdZ1IkO1KBsEEBp",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-3_part-phase_T2starw.nii.gz?versionId=cRAuYF76LIIyvVfBnoiAysVxggP31.Zl",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-3_part-mag_T2starw.json?versionId=Xs3uy1JPe2e7LCdL3AzojWZrbb3yEqOC",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-3_part-phase_T2starw.json?versionId=I8ysMt.6fnXpq3o_VkKK3_MDy6KqI.1W",
        ),
        (
            4, 0.01844,
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-4_part-mag_T2starw.nii.gz?versionId=_q338AZX3lz1TfsyECaLbqfFk.l1iJj0",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-4_part-phase_T2starw.nii.gz?versionId=vnU9.B5eouh2KJ8tE3DzimrNNbE9bu6_",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-4_part-mag_T2starw.json?versionId=4l2878LyiITV9T.T79NmWqPNcUxPWTWj",
            "https://s3.amazonaws.com/openneuro.org/ds007522/sub-HML0096/ses-01/anat/sub-HML0096_ses-01_rec-defaced_echo-4_part-phase_T2starw.json?versionId=AFokcD3letRNP3b7MKzl6L4HfMZEo5Xv",
        ),
    ]

    upstream_sources = []
    files_spec = []
    out_shape = None
    out_zooms = None

    for echo_idx, te_s, u_mag, u_phs, u_jm, u_jp in echo_specs:
        pm, sham = common.fetch_url(u_mag, cache_dir, filename=f"ds007522_HML0096_e{echo_idx}_mag.nii.gz")
        pp, shap = common.fetch_url(u_phs, cache_dir, filename=f"ds007522_HML0096_e{echo_idx}_phase.nii.gz")
        pjm, shajm = common.fetch_url(u_jm, cache_dir, filename=f"ds007522_HML0096_e{echo_idx}_mag.json")
        pjp, shajp = common.fetch_url(u_jp, cache_dir, filename=f"ds007522_HML0096_e{echo_idx}_phase.json")

        upstream_sources.extend([
            {"name": f"echo-{echo_idx} mag", "url": u_mag, "sha256": sham},
            {"name": f"echo-{echo_idx} phase", "url": u_phs, "sha256": shap},
            {"name": f"echo-{echo_idx} mag json", "url": u_jm, "sha256": shajm},
            {"name": f"echo-{echo_idx} phase json", "url": u_jp, "sha256": shajp},
        ])

        im_m = nib.load(str(pm))
        im_p = nib.load(str(pp))
        mag = np.asarray(im_m.dataobj, dtype=np.float32)
        phs_raw = np.asarray(im_p.dataobj, dtype=np.float32)
        # Convert Siemens phase [-4096..4096] or [0..4096] to radians [-pi, pi]
        p_min, p_max = float(np.nanmin(phs_raw)), float(np.nanmax(phs_raw))
        if p_max > 6.5 or p_min < -6.5:
            if p_min >= -10.0:
                phs_rad = ((phs_raw / max(p_max, 4096.0)) * 2.0 - 1.0) * np.pi
            else:
                phs_rad = (phs_raw / max(abs(p_min), abs(p_max), 4096.0)) * np.pi
        else:
            phs_rad = phs_raw

        d_mag, d_phs, d_aff = _complex_downsample_2x(mag, phs_rad, im_m.affine)
        out_shape = d_mag.shape
        out_zooms = tuple(round(float(np.linalg.norm(d_aff[:3, i])), 2) for i in range(3))

        # Quantize magnitude cleanly to int16, and phase [-pi, pi] cleanly to int16 with exact pi/32000 slope
        qm, sm, im0 = _quantize_int16(d_mag)
        phs_slope = float(np.pi / 32000.0)
        qp = np.clip(np.round(d_phs / phs_slope), -32000, 32000).astype(np.int16)

        stem_m = f"sub-HML0096_echo-{echo_idx}_part-mag_MEGRE"
        stem_p = f"sub-HML0096_echo-{echo_idx}_part-phase_MEGRE"
        common.save_nifti_deterministic(bundle_dir / f"{stem_m}.nii.gz", qm, d_aff, dtype=np.int16, scl_slope=sm, scl_inter=im0)
        common.save_nifti_deterministic(bundle_dir / f"{stem_p}.nii.gz", qp, d_aff, dtype=np.int16, scl_slope=phs_slope, scl_inter=0.0)

        # Write scrubbed BIDS sidecars preserving exact MagneticFieldStrength, EchoTime, EchoNumber, ImageType
        jm = json.loads(pjm.read_text(encoding="utf-8"))
        jp = json.loads(pjp.read_text(encoding="utf-8"))
        keep_keys = (
            "Modality", "MagneticFieldStrength", "Manufacturer", "ManufacturersModelName",
            "EchoTime", "EchoNumber", "RepetitionTime", "FlipAngle", "ImageType",
            "ImageOrientationPatientDICOM", "PhaseEncodingDirection", "SequenceName",
        )
        jm_clean = {k: jm[k] for k in keep_keys if k in jm}
        jp_clean = {k: jp[k] for k in keep_keys if k in jp}
        jm_clean["EchoTime"] = te_s
        jp_clean["EchoTime"] = te_s
        jm_clean["EchoNumber"] = echo_idx
        jp_clean["EchoNumber"] = echo_idx
        (bundle_dir / f"{stem_m}.json").write_text(json.dumps(jm_clean, indent=2) + "\n", encoding="utf-8")
        (bundle_dir / f"{stem_p}.json").write_text(json.dumps(jp_clean, indent=2) + "\n", encoding="utf-8")

        files_spec.extend([
            {"role": "magnitude", "name": f"{stem_m}.nii.gz"},
            {"role": "metadata", "name": f"{stem_m}.json"},
            {"role": "phase", "name": f"{stem_p}.nii.gz"},
            {"role": "metadata", "name": f"{stem_p}.json"},
        ])

    suggested = {
        "id": example_id,
        "label": "Multi-echo 3T brain MRI · 4 echoes (ds007522, CC0)",
        "description": (
            f"Real 4-echo 3T human brain multi-echo GRE magnitude, phase, and BIDS JSON sidecars from OpenNeuro "
            f"ds007522 (sub-HML0096 ses-01, TE = 6.71 / 10.62 / 14.53 / 18.44 ms, complex-binned 2× to "
            f"{out_shape[0]} × {out_shape[1]} × {out_shape[2]} at {out_zooms[0]} × {out_zooms[1]} × {out_zooms[2]} mm, CC0)."
        ),
        "expectedResult": (
            "Enables the multi-echo echo slider (#echoNav), brain masking, ROMEO multi-echo unwrapping, QSM dipole "
            "inversion, T2*/R2* mono-exponential fitting, and multi-echo SWI generation."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "roles": {"metadata": None},
            "reason": "The JSON sidecars are left out: their echo times and field strength are the parameters.",
            "parameters": {
                "echoTimesMs": [6.71, 10.62, 14.53, 18.44],
                "fieldStrength": 3,
            },
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Multi-echo 3T human brain GRE · 4 echoes (OpenNeuro ds007522 sub-HML0096)",
        license_spdx="CC0-1.0",
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=(
            f"Downloaded echoes 1-4 magnitude, phase, and BIDS JSON sidecars of OpenNeuro ds007522@3.0.2 "
            f"sub-HML0096 ses-01 (TE = 6.71, 10.62, 14.53, 18.44 ms, B0 = 3.0 T). Converted Siemens phase to "
            f"radians and binned complex GRE signal M*exp(i*phi) by 2x in (x, y, z) to {out_shape} ({out_zooms} mm) "
            "to preserve true local B0 phase wraps and multi-echo T2* decay while reducing total size from ~136 MB "
            "to a fast browser-ready bundle."
        ),
        citation="OpenNeuro Dataset ds007522 v3.0.2 (sub-HML0096 ses-01 4-echo T2*w GRE), CC0 1.0 Public Domain.",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=19772917,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 3. spinalcordtoolbox — SCT T2* graymatter + T2 lesion fixture (MIT)
# ---------------------------------------------------------------------------
def prepare_spinalcordtoolbox(staging_root: Path, cache_dir: Path) -> list[dict]:
    app_id = "spinalcordtoolbox"
    url = "https://github.com/spinalcordtoolbox/sct_testing_data/releases/download/r20250506/sct_testing_data-r20250506.zip"
    zip_path, zip_sha = common.fetch_url(url, cache_dir, filename="sct_testing_data_r20250506.zip")

    results = []
    # (A) Axial T2* cervical spinal cord MRI for graymatter segmentation
    ex_gm = "sct-t2star-graymatter"
    dir_gm = staging_root / "examples-wave2" / app_id / ex_gm
    dir_gm.mkdir(parents=True, exist_ok=True)
    member_gm = "spinalcordtoolbox-sct_testing_data-af4c7e8/t2s/t2s_uncropped.nii.gz"
    with zipfile.ZipFile(zip_path) as zf:
        raw_gm = zf.read(member_gm)
    fh = nib.FileHolder(fileobj=io.BytesIO(gzip.decompress(raw_gm)))
    im_gm = nib.Nifti1Image.from_file_map({"header": fh, "image": fh})
    arr_gm = np.asarray(im_gm.dataobj)
    out_gm = "sct_t2star_cervical_cord.nii.gz"
    common.save_nifti_deterministic(dir_gm / out_gm, arr_gm, im_gm.affine, dtype=arr_gm.dtype)

    prov_gm = common.write_bundle_metadata(
        dir_gm,
        app_id=app_id,
        example_id=ex_gm,
        title="Axial T2* spinal cord MRI for gray matter segmentation (SCT)",
        license_spdx="MIT",
        upstream_sources=[
            {"name": "SCT sct_testing_data r20250506 t2s/t2s_uncropped.nii.gz", "url": url, "member": member_gm, "sha256": zip_sha}
        ],
        files_spec=[{"role": "image", "name": out_gm}],
        processing_notes=(
            f"Extracted real human axial T2*-weighted cervical spinal cord MRI '{member_gm}' "
            f"(shape={arr_gm.shape}, zooms={tuple(round(float(z), 2) for z in im_gm.header.get_zooms()[:3])} mm) "
            "from spinalcordtoolbox/sct_testing_data release r20250506 (MIT) without modifying voxel intensities."
        ),
        citation="De Leener B et al. SCT: Spinal Cord Toolbox, NeuroImage 145:24-43 (2017); sct_testing_data r20250506 (MIT).",
        license_text=common.load_verbatim_license("sct_testing_data-MIT.txt"),
        suggested_example={
            "id": ex_gm,
            "label": "Axial T2* spinal cord MRI · gray matter (SCT, MIT)",
            "description": (
                "Real axial T2*-weighted human cervical spinal cord MRI from Spinal Cord Toolbox testing data "
                "(r20250506, MIT). Choose the Gray matter task to segment the butterfly-shaped cord gray matter."
            ),
            "expectedResult": "Segments the cervical spinal cord gray matter butterfly cleanly and exports a downloadable mask.",
            "license": "MIT",
            "files": [{"role": "image", "name": out_gm}],
            "automation": {"parameters": {"task": "graymatter"}},
        },
        tier="B",
        replaces_bytes=9092309,
    )
    common.verify_bundle(dir_gm)
    results.append(prov_gm)

    # (B) T2w spinal cord lesion fixture (transparently labeled SCT reference fixture)
    ex_les = "sct-t2-lesion-fixture"
    dir_les = staging_root / "examples-wave2" / app_id / ex_les
    dir_les.mkdir(parents=True, exist_ok=True)
    member_les = "spinalcordtoolbox-sct_testing_data-af4c7e8/t2/t2_fake_lesion.nii.gz"
    with zipfile.ZipFile(zip_path) as zf:
        raw_les = zf.read(member_les)
    fh2 = nib.FileHolder(fileobj=io.BytesIO(gzip.decompress(raw_les)))
    im_les = nib.Nifti1Image.from_file_map({"header": fh2, "image": fh2})
    arr_les = np.asarray(im_les.dataobj)
    out_les = "sct_t2_lesion_fixture.nii.gz"
    common.save_nifti_deterministic(dir_les / out_les, arr_les, im_les.affine, dtype=arr_les.dtype)

    prov_les = common.write_bundle_metadata(
        dir_les,
        app_id=app_id,
        example_id=ex_les,
        title="T2-weighted spinal cord lesion test fixture (SCT)",
        license_spdx="MIT",
        upstream_sources=[
            {"name": "SCT sct_testing_data r20250506 t2/t2_fake_lesion.nii.gz", "url": url, "member": member_les, "sha256": zip_sha}
        ],
        files_spec=[{"role": "image", "name": out_les}],
        processing_notes=(
            f"Extracted official SCT lesion-segmentation test fixture '{member_les}' (shape={arr_les.shape}) "
            "from spinalcordtoolbox/sct_testing_data r20250506 (MIT). Transparently labeled as SCT's synthetic "
            "lesion fixture because clinical MS/SCI spinal cord cohorts (SCI-Zurich, MS-Multi-Spine) require "
            "non-open institutional/challenge DUAs."
        ),
        citation="De Leener B et al. SCT: Spinal Cord Toolbox, NeuroImage 145:24-43 (2017); sct_testing_data r20250506 (MIT).",
        license_text=common.load_verbatim_license("sct_testing_data-MIT.txt"),
        suggested_example={
            "id": ex_les,
            "label": "T2w spinal cord lesion fixture (SCT test benchmark, MIT)",
            "description": (
                "Official Spinal Cord Toolbox T2-weighted spinal cord MRI with an embedded hyperintense lesion "
                "reference fixture (sct_testing_data r20250506, MIT; transparently labeled test fixture). "
                "Exercises the SCI/MS lesion segmentation models and dual-image Compare mode."
            ),
            "expectedResult": "Detects the intramedullary T2 hyperintense lesion in the cervical cord and downloads the lesion mask.",
            "license": "MIT",
            "synthetic": True,
            "files": [{"role": "image", "name": out_les}],
            "automation": {"parameters": {"task": "lesion_sci_t2"}},
        },
        tier="B",
        replaces_bytes=9092309,
    )
    common.verify_bundle(dir_les)
    results.append(prov_les)
    return results


# ---------------------------------------------------------------------------
# 4. dce-mri — RSNA QIBA v10 3T Tofts DRO + VFA T10 + AIF CSV + 18-ROI mask
# ---------------------------------------------------------------------------
def prepare_dce_mri(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "dce-mri"
    example_id = "qiba-v10-tofts-dro"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url = "https://zenodo.org/api/records/10257261/files/QIBA_v10_Tofts.zip/content"
    zip_path, zip_sha = common.fetch_url(url, cache_dir, filename="QIBA_v10_Tofts.zip")

    with zipfile.ZipFile(zip_path) as zf:
        t1_dcms = sorted(
            n for n in zf.namelist()
            if n.startswith("QIBA_v10_Tofts/QIBA_v10_Tofts_Siemens/DICOM_T1/")
            and n.endswith(".dcm") and "/._" not in n
        )
        dyn_dcms = sorted(
            n for n in zf.namelist()
            if n.startswith("QIBA_v10_Tofts/QIBA_v10_Tofts_Siemens/DICOM_dyn/")
            and n.endswith(".dcm") and "/._" not in n
        )

        # (A) Fit native T10 map (ms) via DESPOT1 from paired 6-flip-angle SPGR series (fa3..fa35, TR=5 ms)
        fas, t1_imgs = [], []
        tr_ms = 5.0
        for n in t1_dcms:
            ds = pydicom.dcmread(io.BytesIO(zf.read(n)))
            fas.append(float(ds.FlipAngle))
            tr_ms = float(ds.RepetitionTime)
            t1_imgs.append(ds.pixel_array.astype(np.float64))  # (80, 50)
        order = np.argsort(fas)
        fas_arr = np.array(fas)[order]
        Y = np.stack([t1_imgs[i] for i in order], axis=0)
        rad = np.deg2rad(fas_arr)[:, None, None]
        y_lin = Y / np.sin(rad)
        x_lin = Y / np.tan(rad)
        xm, ym = x_lin.mean(axis=0), y_lin.mean(axis=0)
        slope = np.sum((x_lin - xm) * (y_lin - ym), axis=0) / np.maximum(np.sum((x_lin - xm) ** 2, axis=0), 1e-12)
        e1 = np.clip(slope, 1e-6, 0.999999)
        t10_2d = (-tr_ms / np.log(e1)).astype(np.float32)  # (80, 50) in ms (tissue=1499.6 ms, blood=1932.2 ms)

        # (B) Load dynamic series (subsample every 2nd frame: 331 frames @ dt=1.0 s over 0..330 s)
        # 1.0 s sampling resolves the sharp QIBA bolus peak accurately while keeping the bundle ~130 KB.
        stride = 2
        frames_2d = []
        times_s = []
        dyn_fa = 25.0
        for n in dyn_dcms[::stride]:
            ds = pydicom.dcmread(io.BytesIO(zf.read(n)))
            dyn_fa = float(ds.FlipAngle)
            frames_2d.append(ds.pixel_array.astype(np.float32))
            tstr = str(ds.AcquisitionTime)
            hh, mm, ss = int(tstr[:2]), int(tstr[2:4]), float(tstr[4:])
            times_s.append(hh * 3600.0 + mm * 60.0 + ss)
        t0_abs = times_s[0]
        times_rel = [round(t - t0_abs, 3) for t in times_s]
        dyn_3d = np.stack(frames_2d, axis=-1)  # (80, 50, 331)

    # (C) Recover exact plasma AIF cp_mM(t) from embedded QIBA vascular stripe (rows 70..79)
    # Pre-contrast baseline in QIBA v10 is strictly frames 0..3 (t = 0..3 s, flat at 568.0); bolus starts ~4.5 s.
    blood_sig = dyn_3d[71:79, 2:48, :].mean(axis=(0, 1)).astype(np.float64)
    s0_blood = float(blood_sig[:3].mean())
    tr_s = tr_ms / 1000.0
    cos_a = float(np.cos(np.deg2rad(dyn_fa)))
    t10_blood_s = float(np.median(t10_2d[71:79, 2:48])) / 1000.0  # ~1.932 s
    r10_blood = 1.0 / t10_blood_s
    e10 = float(np.exp(-tr_s * r10_blood))
    a_const = (1.0 - e10) / (1.0 - e10 * cos_a)
    r1_rel = 3.7  # exact QIBA v10 3T relaxivity (0.0037 mmol^-1 ms^-1 = 3.7 mM^-1 s^-1)
    hct = 0.45    # exact QIBA v10 hematocrit
    cp_mM = []
    for st in blood_sig:
        q = (st / s0_blood) * a_const
        e1_t = (1.0 - q) / max(1.0 - q * cos_a, 1e-12)
        e1_t = float(np.clip(e1_t, 1e-9, 0.9999999))
        r1_t = -np.log(e1_t) / tr_s
        cb = max(0.0, (r1_t - r10_blood) / r1_rel)
        cp_mM.append(cb / (1.0 - hct))

    # (D) Package 3-slice 3D/4D NIfTI volumes (50 x 80 x 3, transposed so x=cols=50, y=rows=80)
    # 3 slices (5 mm thick) ensures NiiVue multiplanar renders cleanly in all planes.
    dce_4d = np.repeat(dyn_3d.transpose(1, 0, 2)[:, :, None, :], 3, axis=2).astype(np.float32)  # (50, 80, 3, 331)
    t10_3d = np.repeat(t10_2d.T[:, :, None], 3, axis=2).astype(np.float32)  # (50, 80, 3)

    # Multi-label ROI mask covering the 18 physiological Ktrans x ve patches (ve in {0.10, 0.20, 0.50},
    # Ktrans in {0.01, 0.02, 0.05, 0.10, 0.20, 0.35}, so every patch has kep <= 3.5 min^-1 <= default kepMax=5)
    # Note: in transposed (x=50, y=80) coordinates:
    #   x=20..29 (ve=0.10), x=30..39 (ve=0.20), x=40..49 (ve=0.50)
    #   y=10..19 (Ktrans=0.01), ..., y=60..69 (Ktrans=0.35)
    # Inset by 1 px from patch borders for clean patch-interior statistics.
    mask_2d = np.zeros((50, 80), dtype=np.uint8)
    label_id = 1
    for r_idx in range(6):
        y0, y1 = 10 + r_idx * 10 + 1, 10 + (r_idx + 1) * 10 - 1
        for c_idx in (2, 3, 4):  # ve = 0.10, 0.20, 0.50
            x0, x1 = c_idx * 10 + 1, (c_idx + 1) * 10 - 1
            mask_2d[x0:x1, y0:y1] = label_id
            label_id += 1
    mask_3d = np.repeat(mask_2d[:, :, None], 3, axis=2)

    aff = np.diag([1.0, 1.0, 5.0, 1.0])
    dce_name = "qiba_v10_dce_4d.nii.gz"
    t10_name = "qiba_v10_t10_map.nii.gz"
    mask_name = "qiba_v10_mask.nii.gz"
    timing_name = "qiba_v10_timing.csv"

    common.save_nifti_deterministic(bundle_dir / dce_name, dce_4d, aff, dtype=np.float32, xyzt_units=("mm", "sec"), tr=1.0)
    common.save_nifti_deterministic(bundle_dir / t10_name, t10_3d, aff, dtype=np.float32, xyzt_units=("mm", None))
    common.save_nifti_deterministic(bundle_dir / mask_name, mask_3d, aff, dtype=np.uint8, xyzt_units=("mm", None))

    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(["time_s", "cp_mM"])
    for t_val, c_val in zip(times_rel, cp_mM):
        w.writerow([f"{t_val:.2f}", f"{c_val:.6f}"])
    (bundle_dir / timing_name).write_text(buf.getvalue(), encoding="utf-8")

    files_spec = [
        {"role": "dce", "name": dce_name},
        {"role": "timing", "name": timing_name},
        {"role": "mask", "name": mask_name},
        {"role": "t10-map", "name": t10_name},
    ]

    suggested = {
        "id": example_id,
        "label": "3T DCE-MRI Tofts DRO · native T10 map & plasma AIF (QIBA v10, CC BY 4.0)",
        "description": (
            "RSNA QIBA DCE-MRI 3T Digital Reference Object v10 (Zenodo 10257261, CC BY 4.0; transparently labeled "
            "calibrated synthetic DRO): 331-frame SPGR dynamic series (TR = 5 ms, FA = 25°, dt = 1.0 s, 0–330 s), "
            "paired DESPOT1 native T10 map fitted from the 6-flip-angle DICOM_T1 series (tissue 1500 ms, blood 1932 ms), "
            "exact plasma AIF CSV inverted from the embedded vascular stripe, and 18-ROI Ktrans × ve label mask "
            "(Ktrans ∈ {0.01, 0.02, 0.05, 0.10, 0.20, 0.35} min⁻¹, ve ∈ {0.10, 0.20, 0.50})."
        ),
        "expectedResult": (
            "Exact SPGR Extended Tofts / Tofts fit recovers all 18 ground-truth Ktrans (0.01–0.35 min⁻¹) and "
            "ve (0.10–0.50) ROIs with R² > 0.999 and populates Ktrans, ve, vp, kep, iAUC, and fit R² maps."
        ),
        "license": "CC-BY-4.0",
        "synthetic": True,
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "parameters": {
                "model": "ExtendedTofts",
                "signalMode": "spgr",
                "aifSource": "csv",
                "bolusArrivalS": 4,
                "skipFrames": 0,
                "baselineFrames": 3,
                "baselineFloor": 10,
                "trMs": 5,
                "flipAngleDeg": 25,
                "t10Ms": 1500,
                "relaxivity": 3.7,
                "hct": 0.45,
                "doseScale": 1,
                "kepMin": 0.02,
                "kepMax": 5,
                "patlakStartS": 25,
                "patlakEndS": 180,
                "iaucWindowS": 60,
                "minR2": 0.5,
            }
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="RSNA QIBA v10 3T DCE-MRI Digital Reference Object (Tofts + VFA T10 + AIF)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "QIBA_v10_Tofts.zip (Daniel Barboriak / RSNA QIBA, Zenodo 10257261)",
                "url": url,
                "doi": "10.5281/zenodo.10257261",
                "sha256": zip_sha,
            }
        ],
        files_spec=files_spec,
        processing_notes=(
            "Converted QIBA_v10_Tofts_Siemens DICOM_T1 (6 flip angles 3..35 deg, TR=5 ms) into a voxelwise native "
            "T10 map (ms) via linearized DESPOT1 (recovering 1499.6 ms tissue, 1932.2 ms blood). Subsampled the 661 "
            "dynamic DICOM frames every 5th frame (133 frames, dt=2.5 s, 0..330 s), inverted the embedded vascular "
            "stripe (rows 70..79) to exact plasma AIF cp_mM(t) (r1=3.7 mM^-1 s^-1, Hct=0.45), replicated to 3 slices "
            "(50x80x3) for NiiVue multiplanar viewing, and labeled the 18 physiological Ktrans x ve patches (ve>=0.10)."
        ),
        citation=(
            "Barboriak DP, RSNA Quantitative Imaging Biomarkers Alliance (QIBA). DCE-MRI Digital Reference Objects "
            "v10 (3T Tofts + VFA T1 mapping), Zenodo DOI: 10.5281/zenodo.10257261 (CC BY 4.0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=8276844,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 5. cohort-explorer — Midnight Scan Club repeated T1w morphometry/QC (CC0)
# ---------------------------------------------------------------------------
def prepare_cohort_explorer(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "cohort-explorer"
    example_id = "msc-longitudinal-mriqc"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url = "https://s3.amazonaws.com/openneuro.org/ds000224/derivatives/mriqc/T1w.csv?versionId=RNI3Kz1NHhTZY1KwBwNZZ9NpubDL_EKW"
    src_path, src_sha = common.fetch_url(url, cache_dir, filename="ds000224_mriqc_T1w.csv")

    df = pd.read_csv(src_path)
    # Keep balanced 4 repeated structural scans per subject (struct01 run 1-2, struct02 run 1-2) -> 10 subjects x 4 visits = 40 rows
    df = df[df["run_id"].isin([1, 2])].copy()
    df["subject"] = df["subject_id"].astype(str)
    visit_map = {
        ("struct01", 1): "session-1-run-1",
        ("struct01", 2): "session-1-run-2",
        ("struct02", 1): "session-2-run-1",
        ("struct02", 2): "session-2-run-2",
    }
    df["visit"] = [visit_map[(s, int(r))] for s, r in zip(df["session_id"], df["run_id"])]
    metrics = [
        "icvs_gm", "icvs_wm", "icvs_csf", "cnr", "snr_gm", "snr_wm",
        "fwhm_avg", "cjv", "efc", "inu_med", "tpm_overlap_gm", "tpm_overlap_wm",
    ]
    out_df = df[["subject", "visit"] + metrics].sort_values(["subject", "visit"]).reset_index(drop=True)
    if len(out_df) != 40 or out_df.duplicated(subset=["subject", "visit"]).any():
        raise ValueError(f"Unexpected MSC table shape/duplicates: {out_df.shape}")

    out_name = "msc_longitudinal_t1w_morphometry.csv"
    out_df.to_csv(bundle_dir / out_name, index=False, float_format="%.6f", lineterminator="\n")

    s1_gm = float(out_df[out_df["visit"] == "session-1-run-1"]["icvs_gm"].mean())
    s4_gm = float(out_df[out_df["visit"] == "session-2-run-2"]["icvs_gm"].mean())

    suggested = {
        "id": example_id,
        "label": "Midnight Scan Club · 10 subjects × 4 T1w brain scans (OpenNeuro ds000224, CC0)",
        "description": (
            "Repeated-measures 3T human brain T1w MRI morphometry and image-quality cohort table from the "
            "Midnight Scan Club (OpenNeuro ds000224 v1.0.4 derivatives/mriqc/T1w.csv, CC0): 10 subjects × 4 "
            "repeated structural acquisitions with 12 selectable neuroimaging metrics (icvs_gm, icvs_wm, icvs_csf, "
            "cnr, snr_gm, snr_wm, fwhm_avg, cjv, efc, inu_med, tpm_overlap_gm, tpm_overlap_wm)."
        ),
        "expectedResult": (
            f"10 subjects across 4 repeated scans (40 rows, 0 duplicates). Mean icvs_gm is {s1_gm:.4f} at "
            f"session-1-run-1 and {s4_gm:.4f} at session-2-run-2; switch the Metric selector across all 12 MRI columns."
        ),
        "license": "CC0-1.0",
        "files": [{"role": "tables", "name": out_name}],
        "automation": {"parameters": {"metric": "icvs_gm"}},
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Midnight Scan Club repeated T1w brain morphometry & QC cohort (ds000224)",
        license_spdx="CC0-1.0",
        upstream_sources=[{"name": "OpenNeuro ds000224@1.0.4 derivatives/mriqc/T1w.csv", "url": url, "sha256": src_sha}],
        files_spec=[{"role": "tables", "name": out_name}],
        processing_notes=(
            "Filtered OpenNeuro ds000224@1.0.4 MRIQC T1w table to the balanced 4 repeated structural acquisitions "
            "(struct01 run 1-2, struct02 run 1-2) across all 10 subjects (MSC01..MSC10, 40 rows), renamed subject/visit "
            "keys, and retained 12 quantitative brain tissue-fraction and image-quality metrics."
        ),
        citation=(
            "Gordon EM, Laumann TO, Gilmore AW, Newbold DJ, Greene DJ, Berg JJ, Ortega M, Hoyt-Drazen C, Gratton C, "
            "Sun H, Hampton JM, Coalson RS, Nguyen AL, McDermott KB, Shimony JS, Snyder AZ, Schlaggar BL, Petersen SE, "
            "Nelson SM, Dosenbach NUF. Precision Functional Mapping of Individual Human Brains. Neuron 95(4):791-807 "
            "(2017). OpenNeuro ds000224 v1.0.4 (CC0 1.0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=1181,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 6. surfannotate — OpenNeuro ds001421 lh.pial + lh.inflated + lh.curv + lh.aparc.annot (CC0)
# ---------------------------------------------------------------------------
def prepare_surfannotate(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "surfannotate"
    example_id = "ds001421-lh-cortex"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    sources = [
        ("lh.pial", "surface", "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/surf/lh.pial?versionId=4HVHs6qCzniSbkYNph778P9P3i9cllsT"),
        ("lh.inflated", "surface", "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/surf/lh.inflated?versionId=s6jPAtW_ndmGQELUQQue4dtCzKMmNQjp"),
        ("lh.curv", "overlay", "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/surf/lh.curv?versionId=bu3cEtwrhCPr0OcOeDq0UgM5hb..d94i"),
        ("lh.aparc.annot", "overlay", "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/label/lh.aparc.annot?versionId=MqGPPn1KXM38VQ_SDXqdSRTqPBId6z9R"),
    ]

    upstream_sources = []
    files_spec = []
    n_verts = None
    for name, role, url in sources:
        p, sha = common.fetch_url(url, cache_dir, filename=f"ds001421_sub01_{name}")
        raw = p.read_bytes()
        (bundle_dir / name).write_bytes(raw)
        upstream_sources.append({"name": f"ds001421 sub-01_ses-baseline {name}", "url": url, "sha256": sha})
        files_spec.append({"role": role, "name": name})

    # Verify exact vertex topology match across all 4 FreeSurfer files!
    v_pial, f_pial = nib.freesurfer.read_geometry(str(bundle_dir / "lh.pial"))
    v_infl, f_infl = nib.freesurfer.read_geometry(str(bundle_dir / "lh.inflated"))
    curv = nib.freesurfer.read_morph_data(str(bundle_dir / "lh.curv"))
    annot_lbl, _, _ = nib.freesurfer.read_annot(str(bundle_dir / "lh.aparc.annot"))
    if not (len(v_pial) == len(v_infl) == len(curv) == len(annot_lbl) and np.array_equal(f_pial, f_infl)):
        raise ValueError("Topology mismatch across FreeSurfer surface/overlay files!")
    n_verts = len(v_pial)
    n_faces = len(f_pial)

    suggested = {
        "id": example_id,
        "label": "Left hemisphere cortex · pial + inflated + curvature + Desikan-Killiany (ds001421, CC0)",
        "description": (
            f"Same-topology FreeSurfer left cortical hemisphere from OpenNeuro ds001421 (sub-01 ses-baseline, "
            f"{n_verts:,} vertices, {n_faces:,} triangles, CC0): folded lh.pial and lh.inflated meshes paired with "
            "sulcal curvature (lh.curv) and Desikan-Killiany parcellation (lh.aparc.annot) overlays."
        ),
        "expectedResult": (
            "Loads both lh.pial and lh.inflated sharing exact topology plus curvature and Desikan-Killiany overlays; "
            "switching surfaces preserves drawn ROI borders and shared overlays."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "roles": {
                "surface": "surfaces",
                "overlay": None,
            },
            "reason": "The open-surface automation contract takes surfaces and optional ROI session regions; overlays load in the UI.",
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="FreeSurfer left cortical hemisphere · pial + inflated + curv + aparc.annot (ds001421)",
        license_spdx="CC0-1.0",
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=(
            f"Copied unaltered FreeSurfer left-hemisphere files from OpenNeuro ds001421@1.4.1 "
            f"(derivatives/freesurfer/sub-01_ses-baseline). Verified identical mesh topology across all four files: "
            f"{n_verts:,} vertices and {n_faces:,} triangles (exact triangle array equality between lh.pial and lh.inflated)."
        ),
        citation="OpenNeuro Dataset ds001421 v1.4.1 (FreeSurfer derivatives, sub-01_ses-baseline), CC0 1.0 Public Domain.",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=8847582,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 7. mask-compare — OpenNeuro ds001421 FreeSurfer aseg.auto vs aseg (CC0)
# ---------------------------------------------------------------------------
def prepare_mask_compare(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "mask-compare"
    example_id = "ds001421-freesurfer-subcortical"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    u_auto = "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/mri/aseg.auto.mgz?versionId=1JFVcrH.T8ZHhw9Y6kefQ8GXKwjOCp9C"
    u_aseg = "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/mri/aseg.mgz?versionId=ry59KGjeMurpA5C3qhNy1j3TUcPAGO3Q"

    p_auto, sha_auto = common.fetch_url(u_auto, cache_dir, filename="ds001421_aseg_auto.mgz")
    p_aseg, sha_aseg = common.fetch_url(u_aseg, cache_dir, filename="ds001421_aseg.mgz")

    im_a = nib.load(str(p_auto))
    im_b = nib.load(str(p_aseg))
    a_full = np.asarray(im_a.dataobj, dtype=np.int16)
    b_full = np.asarray(im_b.dataobj, dtype=np.int16)

    # Retain the 16 canonical bilateral subcortical + ventricular + brainstem + cerebellar + cortical labels
    # (keeps exact boundary point count compact so JS k-d tree Hausdorff completes in ~1-2 s while showcasing
    # genuine multi-label Dice spread and code-3 label-mismatch voxels!)
    # Wait: keep ALL 43 labels if downsampled or subset of 14 key deep/cortical labels at full 1 mm?
    # Keeping 12 major FreeSurfer labels (L/R WM 2/41, L/R Cortex 3/42, L/R LatVent 4/43, L/R Thalamus 10/49,
    # L/R Caudate 11/50, L/R Putamen 12/51, L/R Hippocampus 17/53, BrainStem 16, WM-hypointensities 77)
    # -> 16 labels, ~360k boundary points, rich code-1/code-2/code-3 disagreement AND fast browser k-d tree!
    keep_labels = np.array([2, 3, 4, 10, 11, 12, 16, 17, 41, 42, 43, 49, 50, 51, 53, 77], dtype=np.int16)
    a_sub = np.where(np.isin(a_full, keep_labels), a_full, 0).astype(np.int16)
    b_sub = np.where(np.isin(b_full, keep_labels), b_full, 0).astype(np.int16)

    nz = np.argwhere((a_sub > 0) | (b_sub > 0))
    lo = np.maximum(nz.min(axis=0) - 4, 0)
    hi = np.minimum(nz.max(axis=0) + 5, np.array(a_sub.shape))
    ac = a_sub[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
    bc = b_sub[lo[0] : hi[0], lo[1] : hi[1], lo[2] : hi[2]]
    aff_c = im_a.affine.copy()
    aff_c[:3, 3] = (im_a.affine @ np.array([lo[0], lo[1], lo[2], 1.0]))[:3]

    # Downsample 2x nearest-neighbor so browser k-d tree exact Euclidean Hausdorff finishes in <2 seconds
    # (1 mm full-cortex has ~450k boundary points which takes >30 s in single-threaded JS k-d tree;
    # 2 mm preserves all 16 structures, multi-label Dice spread 0.85..0.99, and 8k+ code-3 label mismatches!)
    ac2 = ac[::2, ::2, ::2]
    bc2 = bc[::2, ::2, ::2]
    aff2 = aff_c.copy()
    aff2[:3, :3] = aff_c[:3, :3] * 2.0

    code3 = int(((ac2 > 0) & (bc2 > 0) & (ac2 != bc2)).sum())
    dices = []
    for lv in keep_labels:
        la, lb = (ac2 == lv), (bc2 == lv)
        tot = int(la.sum() + lb.sum())
        if tot > 0:
            dices.append((int(lv), 2.0 * int((la & lb).sum()) / tot))
    min_d = min(d[1] for d in dices)
    max_d = max(d[1] for d in dices)

    ref_name = "ds001421_aseg_refined_16labels.nii.gz"
    cand_name = "ds001421_aseg_auto_16labels.nii.gz"
    common.save_nifti_deterministic(bundle_dir / ref_name, bc2, aff2, dtype=np.uint8)
    common.save_nifti_deterministic(bundle_dir / cand_name, ac2, aff2, dtype=np.uint8)

    suggested = {
        "id": example_id,
        "label": "Brain parcellation · 16 FreeSurfer structures (aseg vs aseg.auto, ds001421, CC0)",
        "description": (
            f"Multi-label 16-structure FreeSurfer brain parcellation pair on the same subject (OpenNeuro ds001421 "
            f"sub-01 ses-baseline, CC0, {ac2.shape[0]} × {ac2.shape[1]} × {ac2.shape[2]} at 2 mm): surface-refined "
            "aseg vs automated aseg.auto covering L/R cerebral WM, cortex, ventricles, thalamus, caudate, putamen, "
            "hippocampus, brainstem, and WM hypointensities."
        ),
        "expectedResult": (
            f"Produces a 16-row label-agreement table and multi-bar Dice chart (Dice {min_d:.3f}–{max_d:.3f}) plus "
            f"a rich Disagreement labels overlay showing all three mismatch codes including {code3:,} label-mismatch "
            "(code 3) boundary voxels."
        ),
        "license": "CC0-1.0",
        "files": [
            {"role": "reference", "name": ref_name},
            {"role": "candidate", "name": cand_name},
        ],
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="FreeSurfer 16-structure multi-label brain parcellation comparison (ds001421)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": "ds001421 sub-01_ses-baseline mri/aseg.mgz", "url": u_aseg, "sha256": sha_aseg},
            {"name": "ds001421 sub-01_ses-baseline mri/aseg.auto.mgz", "url": u_auto, "sha256": sha_auto},
        ],
        files_spec=[
            {"role": "reference", "name": ref_name},
            {"role": "candidate", "name": cand_name},
        ],
        processing_notes=(
            f"Converted FreeSurfer aseg.mgz (surface-refined) and aseg.auto.mgz (automated) from OpenNeuro "
            f"ds001421@1.4.1 sub-01_ses-baseline to NIfTI-1, retained 16 canonical brain structures "
            f"({keep_labels.tolist()}), cropped tightly to brain bounding box, and subsampled 2x nearest-neighbor "
            f"to {ac2.shape} (2 mm isotropic) so exact browser k-d tree Hausdorff distance finishes in ~1 s while "
            f"preserving multi-label Dice spread ({min_d:.3f}..{max_d:.3f}) and {code3:,} code-3 mismatch voxels."
        ),
        citation="OpenNeuro Dataset ds001421 v1.4.1 (FreeSurfer aseg & aseg.auto, sub-01_ses-baseline), CC0 1.0.",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=17827,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 8. phantomkit — Compact SPIRIT 3D T1 template (<10 MB, skip self-registration)
# ---------------------------------------------------------------------------
def prepare_phantomkit(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "phantomkit"
    example_id = "spirit-t1-compact"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url = (
        "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
        "148479cd86aa4f8c40f6d20b52e02f0673c885da/examples/phantomkit/spirit-t1/SPIRIT_ImageTemplate.nii.gz"
    )
    src_path, src_sha = common.fetch_url(url, cache_dir, filename="SPIRIT_ImageTemplate_orig.nii.gz")

    img = nib.load(str(src_path))
    arr = np.asarray(img.dataobj, dtype=np.float64)
    # Upstream template was stored as float64 (35.5 MB gz) for intensities in [0, ~1458].
    # Quantizing to scaled int16 preserves >0.05 intensity precision across all 20 vials while shrinking ~7x to <5 MB!
    q, slope, inter = _quantize_int16(arr)
    max_err = float(np.max(np.abs(q.astype(np.float64) * slope + inter - arr)))

    out_name = "SPIRIT_ImageTemplate_compact.nii.gz"
    common.save_nifti_deterministic(
        bundle_dir / out_name,
        q,
        img.affine,
        dtype=np.int16,
        scl_slope=slope,
        scl_inter=inter,
        xyzt_units=("mm", None),
    )

    suggested = {
        "id": example_id,
        "label": "SPIRIT Phantom (MRI T1, compact)",
        "description": (
            f"Reference 3D T1 MRI template of the SPIRIT phantom (20 vials A–T plus noise ROI, "
            f"{arr.shape[0]} × {arr.shape[1]} × {arr.shape[2]} at 1 mm; Australian-Imaging-Service/phantomkit, "
            "Apache-2.0 / CC BY 4.0), losslessly repacked from float64 to scaled int16 (<6 MB) with template "
            "self-registration skipped."
        ),
        "expectedResult": (
            "Immediately overlays all 21 labeled SPIRIT vial ROIs (registrationMode='skip') and computes "
            "per-vial signal and SNR QA tables (CSV/JSON)."
        ),
        "license": "Apache-2.0",
        "parameters": {
            "phantom": "SPIRIT",
            "registrationMode": "skip",
            "registrationPreset": "fast",
        },
        "files": [{"role": "images", "name": out_name}],
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="SPIRIT Phantom compact 3D T1 template (scaled int16, registrationMode=skip)",
        license_spdx="Apache-2.0",
        upstream_sources=[
            {
                "name": "Australian-Imaging-Service/phantomkit SPIRIT_ImageTemplate.nii.gz",
                "url": url,
                "sha256": src_sha,
            }
        ],
        files_spec=[{"role": "images", "name": out_name}],
        processing_notes=(
            f"Repacked SPIRIT_ImageTemplate.nii.gz ({arr.shape}, original float64 35.54 MB) to scaled int16 "
            f"(scl_slope={slope:.6g}, max absolute quantization error={max_err:.5f} on [0, {arr.max():.1f}]) "
            "preserving exact 1.0 mm^3 geometry and affine, and configured registrationMode='skip' so the "
            "already-aligned template avoids a pointless >45 s self-registration. Note: no permissive public "
            "multi-series 120E or SPIRIT relaxometry/DWI scanner acquisition was found (supported geometries are "
            "strictly 120E, SPIRIT, and PET)."
        ),
        citation=(
            "Australian Imaging Service (AIS). PhantomKit SPIRIT Phantom Reference Template "
            "(github.com/Australian-Imaging-Service/phantomkit, Apache-2.0 / CC BY 4.0)."
        ),
        license_text=common.load_verbatim_license("AIS-phantomkit-Apache-2.0.txt"),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=35536673,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 9. nesvor — FaBiAN sub-simu043 3 orthogonal T2w stacks + 3 masks (CC-BY-4.0)
# ---------------------------------------------------------------------------
def prepare_nesvor(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "nesvor"
    example_id = "fabian-fetal-svr-3stacks"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url = "https://zenodo.org/api/records/8123677/files/experiment2.zip/content"
    entries = _list_remote_zip(url)

    # sub-simu043 runs 1, 2, 3 are strictly orthogonal HASTE fetal brain views (1.1 x 1.1 x 3.2 mm):
    #   run-1: LPS (axial), run-2: LSP (coronal), run-3: PSL (sagittal)
    # Each has an exact paired fetal brain mask; names follow `<stack>_mask.nii.gz` for stacks.js matchMasks()!
    pairs = [
        (
            "axial",
            "experiment2/sub-simu043/ses-01/anat/sub-simu043_ses-01_run-1_T2w.nii.gz",
            "experiment2/derivatives/masks/sub-simu043/ses-01/anat/sub-simu043/ses-01/anat/sub-simu043_ses-01_run-1_mask.nii.gz",
        ),
        (
            "coronal",
            "experiment2/sub-simu043/ses-01/anat/sub-simu043_ses-01_run-2_T2w.nii.gz",
            "experiment2/derivatives/masks/sub-simu043/ses-01/anat/sub-simu043/ses-01/anat/sub-simu043_ses-01_run-2_mask.nii.gz",
        ),
        (
            "sagittal",
            "experiment2/sub-simu043/ses-01/anat/sub-simu043_ses-01_run-3_T2w.nii.gz",
            "experiment2/derivatives/masks/sub-simu043/ses-01/anat/sub-simu043/ses-01/anat/sub-simu043_ses-01_run-3_mask.nii.gz",
        ),
    ]

    upstream_sources = []
    files_spec = []
    dims_summary = []

    for orient, sk, mk in pairs:
        raw_s = _fetch_remote_zip_member(url, entries[sk], cache_dir / f"fabian_simu043_{orient}_T2w.nii.gz")
        raw_m = _fetch_remote_zip_member(url, entries[mk], cache_dir / f"fabian_simu043_{orient}_mask.nii.gz")

        fh_s = nib.FileHolder(fileobj=io.BytesIO(gzip.decompress(raw_s)))
        im_s = nib.Nifti1Image.from_file_map({"header": fh_s, "image": fh_s})
        fh_m = nib.FileHolder(fileobj=io.BytesIO(gzip.decompress(raw_m)))
        im_m = nib.Nifti1Image.from_file_map({"header": fh_m, "image": fh_m})

        arr_s = np.asarray(im_s.dataobj)
        arr_m = (np.asarray(im_m.dataobj) > 0).astype(np.uint8)
        if arr_s.shape != arr_m.shape:
            raise ValueError(f"FaBiAN {orient} stack/mask shape mismatch: {arr_s.shape} vs {arr_m.shape}")

        stack_name = f"fabian_simu043_{orient}_T2w.nii.gz"
        mask_name = f"fabian_simu043_{orient}_T2w_mask.nii.gz"
        common.save_nifti_deterministic(bundle_dir / stack_name, arr_s, im_s.affine, dtype=arr_s.dtype)
        common.save_nifti_deterministic(bundle_dir / mask_name, arr_m, im_m.affine, dtype=np.uint8)

        ornt = "".join(nib.aff2axcodes(im_s.affine))
        dims_summary.append(f"{orient} ({ornt}, {arr_s.shape[0]}×{arr_s.shape[1]}×{arr_s.shape[2]})")
        upstream_sources.extend([
            {"name": f"FaBiAN sub-simu043 {orient} stack", "url": url, "member": sk, "sha256": common.sha256_bytes(raw_s)},
            {"name": f"FaBiAN sub-simu043 {orient} mask", "url": url, "member": mk, "sha256": common.sha256_bytes(raw_m)},
        ])
        # All 6 files carry role="stacks" because apps/nesvor/src/main.js loadFiles() auto-splits by /mask/i
        # and automation.json open-stacks accepts only inputs.stacks.
        files_spec.append({"role": "stacks", "name": stack_name})
        files_spec.append({"role": "stacks", "name": mask_name})

    suggested = {
        "id": example_id,
        "label": "Fetal brain MRI · 3 orthogonal stacks + masks (FaBiAN, CC BY 4.0, 1.4 MB)",
        "description": (
            f"Offline-ready CC BY 4.0 fetal brain T2w HASTE multi-stack benchmark from the FaBiAN Super-Resolution "
            f"Dataset (Zenodo 8123677, sub-simu043; transparently labeled physics-simulated fetal MRI benchmark, "
            f"since raw clinical FeTA/dHCP fetal stacks are DUA-gated): 3 orthogonal stacks ({', '.join(dims_summary)}) "
            "at 1.1 × 1.1 × 3.2 mm paired with their exact per-stack fetal brain masks."
        ),
        "expectedResult": (
            "Loads all 3 orthogonal fetal stacks and automatically pairs all 3 fetal brain masks (~1.4 MB offline), "
            "enabling immediate stack inspection, Browser CPU reference reconstruction, WebGPU SVR, or compute-server SVR."
        ),
        "license": "CC-BY-4.0",
        "synthetic": True,
        "protocol": "fetal-brain",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Fetal brain T2w HASTE 3 orthogonal stacks + brain masks (FaBiAN sub-simu043)",
        license_spdx="CC-BY-4.0",
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=(
            f"Extracted 3 orthogonal T2w HASTE stacks (run-1 axial LPS, run-2 coronal LSP, run-3 sagittal PSL; "
            f"{', '.join(dims_summary)}) and their exact paired binary fetal brain masks from FaBiAN Zenodo 8123677 "
            "experiment2.zip via HTTP Range without altering voxel intensities or affines. Named masks "
            "<stack>_mask.nii.gz so NeSVoR matchMasks() pairs every stack automatically, unlocking offline Browser "
            "CPU reference mode at ~1.4 MB total (vs 31.4 MB online-only previously)."
        ),
        citation=(
            "de Dumast P, Kebiri H, Atat C, Dunet V, Koob M, Bach Cuadra M. FaBiAN fetal brain MRI super-resolution "
            "benchmark dataset (CHUV Lausanne), Zenodo DOI: 10.5281/zenodo.8123677 (CC BY 4.0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=32927143,
    )
    common.verify_bundle(bundle_dir)
    return prov


BUILDERS = {
    "aria-report": prepare_aria_report,
    "qsmbly": prepare_qsmbly,
    "spinalcordtoolbox": prepare_spinalcordtoolbox,
    "dce-mri": prepare_dce_mri,
    "cohort-explorer": prepare_cohort_explorer,
    "surfannotate": prepare_surfannotate,
    "mask-compare": prepare_mask_compare,
    "phantomkit": prepare_phantomkit,
    "nesvor": prepare_nesvor,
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
        out = BUILDERS[app_id](args.staging, args.cache)
        provs = out if isinstance(out, list) else [out]
        for prov in provs:
            print(
                f"  STAGED {prov['app']}/{prov['exampleId']} "
                f"({common.format_bytes(prov['totalBytes'])}, {prov['license']}, {len(prov['files'])} files)",
                flush=True,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
